import { and, desc, eq, inArray, isNull, like, notInArray, or } from 'drizzle-orm'
import { DOCUMENT_SCAN_CATEGORIES, type DocumentCategory } from '#shared/utils/domain'
import { documents } from '../database/schema'
import type { DbExecutor } from '../utils/db'
import { buildStorageKey, useObjectStorage } from './storage'
import { documentCaption } from './document-caption'
import { useDocScanWorker, type DocScanIssue } from './docscan'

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
    /** The day the band shows: when the document was captured. */
    capturedAt?: Date
    cropped?: boolean
    legacy?: boolean
  },
): Promise<ScannedPage | null> {
  const caption = await documentCaption(db, companyId, {
    tripId: input.tripId ?? undefined,
    containerId: input.containerId ?? undefined,
    chassisId: input.chassisId ?? undefined,
    at: input.capturedAt,
  })
  const scanner = useDocScanWorker()
  const scanned = await scanner.restore(input.bytes, { caption, cropped: input.cropped, legacy: input.legacy })
  if (scanned.ok && scanned.image) {
    return { bytes: scanned.image, mimeType: scanned.mimeType, scanVersion: scanned.engineVersion, issues: scanned.issues }
  }
  console.warn('[docscan] cleanup failed, captioning the photo as taken:', scanned.error)
  if (!caption.length || input.legacy) return null
  const captioned = await scanner.restore(input.bytes, { caption, cleanup: false })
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
  const scanner = useDocScanWorker()
  const version = await scanner.engineVersion()
  if (!version) return 0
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
      await new Promise(resolve => setTimeout(resolve, options.pauseMs ?? 500))
    }
  }
}
