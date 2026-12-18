import { and, desc, eq, inArray, isNull, like, notInArray, or } from 'drizzle-orm'
import { DOCUMENT_SCAN_CATEGORIES, type DocumentCategory } from '#shared/utils/domain'
import { documents, fuelReceipts } from '../database/schema'
import type { DbExecutor } from '../utils/db'
import { buildStorageKey, useObjectStorage } from './storage'
import { documentCaption } from './document-caption'
import { useDocScanWorker, type DocScanCaptionField, type DocScanIssue } from './docscan'

export interface ScannedPage {
  bytes: Buffer
  mimeType: string
  /** Engine version, or null when only the caption band was added. */
  scanVersion: string | null
  issues: DocScanIssue[]
}

/** Paperwork (BOL, EIR, tickets…) gets the scanner; photos of equipment never do. */
export function isScannedCategory(category: string, mimeType: string): boolean {
  return mimeType.startsWith('image/') && (DOCUMENT_SCAN_CATEGORIES as readonly string[]).includes(category)
}

/**
 * A photographed document turned into its clean page with the black caption
 * band under it (container, chassis, date, customer). If the cleanup fails
 * the band still goes on the photo as taken; null when even that fails, so
 * the caller keeps the photo it has.
 */
export async function scanDocumentPage(
  db: DbExecutor,
  companyId: string,
  input: {
    bytes: Buffer
    tripId?: string | null
    containerId?: string | null
    chassisId?: string | null
    /** When the document was first scanned (a retake keeps it), which picks its trip leg. */
    capturedAt?: Date
    category?: string
    cropped?: boolean
    legacy?: boolean
  },
): Promise<ScannedPage | null> {
  const caption = await documentCaption(db, companyId, {
    tripId: input.tripId ?? undefined,
    containerId: input.containerId ?? undefined,
    chassisId: input.chassisId ?? undefined,
    at: input.capturedAt,
    category: input.category,
  })
  return cleanPage(input.bytes, { caption, cropped: input.cropped, legacy: input.legacy })
}

/**
 * Any photographed page (paperwork, a fuel receipt) through the scanner,
 * with an optional caption band. If the cleanup fails, a caption still goes
 * on the photo as taken; null when there's nothing to show for it.
 */
export async function cleanPage(
  bytes: Buffer,
  options: { caption?: DocScanCaptionField[], cropped?: boolean, legacy?: boolean } = {},
): Promise<ScannedPage | null> {
  const caption = options.caption ?? []
  const scanner = useDocScanWorker()
  const scanned = await scanner.restore(bytes, { caption, cropped: options.cropped, legacy: options.legacy })
  if (scanned.ok && scanned.image) {
    return { bytes: scanned.image, mimeType: scanned.mimeType, scanVersion: scanned.engineVersion, issues: scanned.issues }
  }
  console.warn('[docscan] cleanup failed:', scanned.error)
  if (!caption.length || options.legacy) return null
  const captioned = await scanner.restore(bytes, { caption, cleanup: false })
  if (!captioned.ok || !captioned.image) return null
  return { bytes: captioned.image, mimeType: captioned.mimeType, scanVersion: null, issues: [] }
}

/** The stored name's extension made to match the bytes behind it. */
export function nameForMime(fileName: string, mimeType: string): string {
  const extension = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpg' : null
  if (!extension) return fileName
  const pattern = extension === 'png' ? /\.png$/i : /\.jpe?g$/i
  return pattern.test(fileName) ? fileName : `${fileName.replace(/\.[^.]+$/, '')}.${extension}`
}

/** Stored under this prefix, a photo as the driver captured it (see the upload route). */
const CAPTURED_PREFIX = 'original-'

function isCapturedPhoto(key: string | null): key is string {
  return Boolean(key && key.split('/').pop()?.includes(`-${CAPTURED_PREFIX}`))
}

export function capturedPhotoName(fileName: string): string {
  return `${CAPTURED_PREFIX}${fileName}`
}

/**
 * Redo every scanned document the current engine didn't make, newest first,
 * one at a time so the server stays responsive. A document with its captured
 * photo kept is redone from that photo; an older one only has the page this
 * server stored before (already cropped, maybe already captioned), which is
 * kept as its original and cleaned again in legacy mode. Returns how many
 * were redone.
 */
export async function rescanStoredDocuments(db: DbExecutor, options: { pauseMs?: number } = {}): Promise<number> {
  const version = await useDocScanWorker().engineVersion()
  if (!version) return 0
  return await rescanDocuments(db, version, options.pauseMs ?? 500)
    + await rescanFuelReceipts(db, version, options.pauseMs ?? 500)
}

async function rescanDocuments(db: DbExecutor, version: string, pauseMs: number): Promise<number> {
  const failedMark = `${version}-failed`
  const storage = useObjectStorage()
  let redone = 0

  for (;;) {
    const batch = await db
      .select({
        id: documents.id,
        companyId: documents.companyId,
        category: documents.category,
        fileName: documents.fileName,
        storageKey: documents.storageKey,
        originalStorageKey: documents.originalStorageKey,
        tripId: documents.tripId,
        containerId: documents.containerId,
        chassisId: documents.chassisId,
        createdAt: documents.createdAt,
      })
      .from(documents)
      .where(and(
        isNull(documents.deletedAt),
        inArray(documents.category, DOCUMENT_SCAN_CATEGORIES as DocumentCategory[]),
        like(documents.mimeType, 'image/%'),
        or(isNull(documents.scanVersion), notInArray(documents.scanVersion, [version, failedMark])),
      ))
      .orderBy(desc(documents.createdAt))
      .limit(10)
    if (!batch.length) return redone

    for (const doc of batch) {
      const legacy = !isCapturedPhoto(doc.originalStorageKey)
      const sourceKey = doc.originalStorageKey ?? doc.storageKey
      let page: ScannedPage | null = null
      try {
        page = await scanDocumentPage(db, doc.companyId, {
          bytes: await storage.get(sourceKey),
          tripId: doc.tripId,
          containerId: doc.containerId,
          chassisId: doc.chassisId,
          capturedAt: doc.createdAt,
          category: doc.category,
          legacy,
        })
      }
      catch (error) {
        console.warn('[docscan] rescan could not read', doc.id, error instanceof Error ? error.message : error)
      }
      if (!page?.scanVersion) {
        await db.update(documents).set({ scanVersion: failedMark }).where(eq(documents.id, doc.id))
        continue
      }
      const fileName = nameForMime(doc.fileName, page.mimeType)
      const stored = await storage.put(buildStorageKey(doc.companyId, doc.category, fileName), page.bytes, page.mimeType)
      await db
        .update(documents)
        .set({
          storageKey: stored.key,
          fileName,
          mimeType: page.mimeType,
          sizeBytes: stored.size,
          thumbnailKey: null,
          // The page it replaces is kept: the only source an old document has.
          originalStorageKey: doc.originalStorageKey ?? doc.storageKey,
          scanVersion: page.scanVersion,
          scanIssues: page.issues,
        })
        .where(eq(documents.id, doc.id))
      // The page it replaced is no longer anyone's file once a captured photo exists.
      if (doc.originalStorageKey && doc.storageKey !== doc.originalStorageKey) {
        await storage.delete(doc.storageKey).catch(() => undefined)
      }
      redone++
      await new Promise(resolve => setTimeout(resolve, pauseMs))
    }
  }
}

/**
 * Fuel receipts were stored as the photo taken, so each is its own captured
 * photo: kept as the original, and the clean page made from it.
 */
async function rescanFuelReceipts(db: DbExecutor, version: string, pauseMs: number): Promise<number> {
  const failedMark = `${version}-failed`
  const storage = useObjectStorage()
  let redone = 0
  for (;;) {
    const batch = await db
      .select({
        id: fuelReceipts.id,
        companyId: fuelReceipts.companyId,
        storageKey: fuelReceipts.storageKey,
        originalStorageKey: fuelReceipts.originalStorageKey,
      })
      .from(fuelReceipts)
      .where(and(
        isNull(fuelReceipts.deletedAt),
        like(fuelReceipts.mimeType, 'image/%'),
        or(isNull(fuelReceipts.scanVersion), notInArray(fuelReceipts.scanVersion, [version, failedMark])),
      ))
      .orderBy(desc(fuelReceipts.purchasedAt))
      .limit(10)
    if (!batch.length) return redone

    for (const receipt of batch) {
      const original = receipt.originalStorageKey ?? receipt.storageKey
      let page: ScannedPage | null = null
      try {
        page = await cleanPage(await storage.get(original))
      }
      catch (error) {
        console.warn('[docscan] rescan could not read receipt', receipt.id, error instanceof Error ? error.message : error)
      }
      if (!page?.scanVersion) {
        await db.update(fuelReceipts).set({ scanVersion: failedMark }).where(eq(fuelReceipts.id, receipt.id))
        continue
      }
      const stored = await storage.put(buildStorageKey(receipt.companyId, 'fuel_receipt', 'receipt.png'), page.bytes, page.mimeType)
      await db
        .update(fuelReceipts)
        .set({
          storageKey: stored.key,
          mimeType: page.mimeType,
          sizeBytes: stored.size,
          originalStorageKey: original,
          scanVersion: page.scanVersion,
          scanIssues: page.issues,
        })
        .where(eq(fuelReceipts.id, receipt.id))
      if (receipt.storageKey !== original) await storage.delete(receipt.storageKey).catch(() => undefined)
      redone++
      await new Promise(resolve => setTimeout(resolve, pauseMs))
    }
  }
}

/**
 * Replace a document's photo with a retake: cleaned and captioned like a
 * new upload, the same document (links, kind, name) kept, and the files it
 * replaces removed.
 */
export async function retakeDocumentPhoto(
  db: DbExecutor,
  companyId: string,
  id: string,
  input: { bytes: Buffer, mimeType: string, cropped?: boolean },
) {
  const [doc] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, id), eq(documents.companyId, companyId), isNull(documents.deletedAt)))
    .limit(1)
  if (!doc) return null
  const storage = useObjectStorage()
  const scanned = isScannedCategory(doc.category, input.mimeType)
    ? await scanDocumentPage(db, companyId, {
        bytes: input.bytes,
        tripId: doc.tripId,
        containerId: doc.containerId,
        chassisId: doc.chassisId,
        capturedAt: doc.createdAt,
        category: doc.category,
        cropped: input.cropped,
      })
    : null
  const bytes = scanned?.bytes ?? input.bytes
  const mimeType = scanned?.mimeType ?? input.mimeType
  const fileName = nameForMime(doc.fileName, mimeType)
  const stored = await storage.put(buildStorageKey(companyId, doc.category, fileName), bytes, mimeType)
  const original = scanned
    ? await storage.put(buildStorageKey(companyId, doc.category, capturedPhotoName(doc.fileName)), input.bytes, input.mimeType)
    : null
  const [updated] = await db
    .update(documents)
    .set({
      storageKey: stored.key,
      fileName,
      mimeType,
      sizeBytes: stored.size,
      checksum: stored.checksum,
      thumbnailKey: null,
      originalStorageKey: original?.key ?? null,
      scanVersion: scanned?.scanVersion ?? null,
      scanIssues: scanned?.issues ?? [],
    })
    .where(eq(documents.id, doc.id))
    .returning({
      id: documents.id,
      category: documents.category,
      fileName: documents.fileName,
      mimeType: documents.mimeType,
      sizeBytes: documents.sizeBytes,
      tripId: documents.tripId,
      containerId: documents.containerId,
      createdAt: documents.createdAt,
      scanIssues: documents.scanIssues,
    })
  for (const key of [doc.storageKey, doc.originalStorageKey, doc.thumbnailKey]) {
    if (key) await storage.delete(key).catch(() => undefined)
  }
  return updated ?? null
}
