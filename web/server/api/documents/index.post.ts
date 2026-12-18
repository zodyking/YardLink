import { createHash } from 'node:crypto'
import { z } from 'zod'
import { DOCUMENT_CATEGORIES } from '#shared/utils/domain'
import { chassis, containers, documents, locations, trips } from '../../database/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { capturedPhotoName, isScannedCategory, nameForMime, scanDocumentPage } from '../../services/document-scan'
import { assertUploadAllowed, buildStorageKey, useObjectStorage } from '../../services/storage'
import { requireAuth } from '../../utils/session'

const schema = z.object({
  /** `data:image/jpeg;base64,…` — the same shape the camera scan route takes. */
  dataUrl: z.string().min(32).max(36_000_000),
  fileName: z.string().trim().min(1).max(180),
  category: z.enum(DOCUMENT_CATEGORIES).default('PHOTO'),
  tripId: z.string().uuid().optional(),
  containerId: z.string().uuid().optional(),
  chassisId: z.string().uuid().optional(),
  locationId: z.string().uuid().optional(),
  /** The phone's document scanner already found and squared up the page. */
  cropped: z.boolean().optional(),
})

/** The shape the driver app and the web console both read back. */
const returnedColumns = {
  id: documents.id,
  category: documents.category,
  fileName: documents.fileName,
  mimeType: documents.mimeType,
  sizeBytes: documents.sizeBytes,
  tripId: documents.tripId,
  containerId: documents.containerId,
  createdAt: documents.createdAt,
  scanIssues: documents.scanIssues,
}

const DATA_URL_RE = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/

/**
 * Save a photo or document on the server so the driver's phone, the web app
 * and dispatch all see the same file. A file filed on a trip is also filed on
 * that trip's container and chassis.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const body = await readValidatedJson(event, schema)
  const db = useDb()

  const match = DATA_URL_RE.exec(body.dataUrl)
  if (!match) throw createError({ statusCode: 422, statusMessage: 'The file could not be read.' })
  let mimeType = match[1]!.toLowerCase()
  let bytes = Buffer.from(match[2]!, 'base64')
  assertUploadAllowed(mimeType, bytes.byteLength)

  let { containerId, chassisId } = body
  if (body.tripId) {
    const [trip] = await db
      .select({ containerId: trips.containerId, chassisId: trips.chassisId })
      .from(trips)
      .where(and(eq(trips.id, body.tripId), eq(trips.companyId, auth.companyId)))
      .limit(1)
    if (!trip) throw createError({ statusCode: 404, statusMessage: 'Trip not found.' })
    containerId ??= trip.containerId ?? undefined
    chassisId ??= trip.chassisId ?? undefined
  }
  // Never file against another company's records.
  const owned = async (table: typeof containers | typeof chassis | typeof locations, id?: string) => {
    if (!id) return
    const [row] = await db.select({ id: table.id }).from(table).where(and(eq(table.id, id), eq(table.companyId, auth.companyId))).limit(1)
    if (!row) throw createError({ statusCode: 404, statusMessage: 'Record not found.' })
  }
  await owned(containers, containerId)
  await owned(chassis, chassisId)
  await owned(locations, body.locationId)

  // The same picture saved twice — a double tap, a retried upload — is the
  // same document. Hand back the one already on file instead of a copy. A
  // scanned document is known by the photo as captured, checked before the
  // scanner runs so a retry isn't cleaned up twice.
  const fingerprint = createHash('sha256').update(bytes).digest('hex')
  const sameSubject = containerId
    ? eq(documents.containerId, containerId)
    : body.tripId
      ? eq(documents.tripId, body.tripId)
      : null
  if (sameSubject) {
    const [twin] = await db
      .select(returnedColumns)
      .from(documents)
      .where(and(
        eq(documents.companyId, auth.companyId),
        eq(documents.checksum, fingerprint),
        isNull(documents.deletedAt),
        sameSubject,
      ))
      .limit(1)
    if (twin) return { document: twin }
  }

  // A paper form photographed (not a photo of equipment) is turned into its
  // clean page — found, flattened, black on white at 300 DPI — with the black
  // band under it work asks for: container, chassis, date and customer. The
  // photo as captured is kept too, so the page can be redone as the scanner
  // improves. Best-effort: if cleanup fails the band still goes on the photo,
  // and if even that fails the original is stored as it came.
  const original = isScannedCategory(body.category, mimeType) ? { bytes, mimeType } : null
  let scanVersion: string | null = null
  let scanIssues: string[] = []
  if (original) {
    const page = await scanDocumentPage(db, auth.companyId, {
      bytes,
      tripId: body.tripId,
      containerId,
      chassisId,
      category: body.category,
      cropped: body.cropped,
    })
    if (page) {
      bytes = page.bytes
      mimeType = page.mimeType
      scanVersion = page.scanVersion
      scanIssues = page.issues
    }
  }

  // Keep the stored name's extension honest when the scanner re-encoded the
  // photo (a PNG page, a captioned JPEG).
  const fileName = original ? nameForMime(body.fileName, mimeType) : body.fileName

  const storage = useObjectStorage()
  const stored = await storage.put(buildStorageKey(auth.companyId, body.category, fileName), bytes, mimeType)
  const originalStored = original && original.bytes !== bytes
    ? await storage.put(buildStorageKey(auth.companyId, body.category, capturedPhotoName(body.fileName)), original.bytes, original.mimeType)
    : null

  const [doc] = await db
    .insert(documents)
    .values({
      companyId: auth.companyId,
      category: body.category,
      fileName,
      mimeType,
      sizeBytes: stored.size,
      storageKey: stored.key,
      checksum: original ? fingerprint : stored.checksum,
      tripId: body.tripId ?? null,
      containerId: containerId ?? null,
      chassisId: chassisId ?? null,
      locationId: body.locationId ?? null,
      ocrStatus: 'NOT_IMPLEMENTED',
      uploadedByUserId: auth.userId,
      originalStorageKey: originalStored?.key ?? null,
      scanVersion,
      scanIssues,
    })
    .returning(returnedColumns)

  return { document: doc }
})
