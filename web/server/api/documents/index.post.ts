import { createHash } from 'node:crypto'
import { z } from 'zod'
import { DOCUMENT_CATEGORIES, DOCUMENT_SCAN_CATEGORIES } from '#shared/utils/domain'
import { chassis, containers, documents, locations, trips } from '../../database/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { useDocScanWorker } from '../../services/docscan'
import { documentCaption } from '../../services/document-caption'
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

  // A paper form photographed (not a photo of equipment) gets cleaned up
  // once, here, before it is ever stored: found on the page, squared up,
  // de-shadowed and pushed to black ink on white so it reads like a scan.
  // Under it goes the black band work asks for: container, chassis, date
  // and customer. Still just a JPEG afterward, so it goes out over SMS/MMS
  // like any photo. Best-effort: if the cleanup fails the band still goes on
  // the photo as taken, and if even that fails the original is stored.
  if (mimeType.startsWith('image/') && (DOCUMENT_SCAN_CATEGORIES as readonly string[]).includes(body.category)) {
    const caption = await documentCaption(db, auth.companyId, { tripId: body.tripId, containerId, chassisId })
    const scanner = useDocScanWorker()
    let scanned = await scanner.restore(bytes, { caption, cropped: body.cropped })
    if (!scanned.ok && caption.length) scanned = await scanner.restore(bytes, { caption, cleanup: false })
    if (scanned.ok && scanned.image) {
      bytes = scanned.image
      mimeType = 'image/jpeg'
    }
  }

  // The same picture saved twice — a double tap, a retried upload — is the
  // same document. Hand back the one already on file instead of a copy.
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

  // Keep the stored name's extension honest when scan cleanup re-encoded
  // the photo as a JPEG — the bytes behind a ".png"/".heic" name would
  // otherwise no longer match what the name claims.
  const fileName = mimeType === 'image/jpeg' && !/\.jpe?g$/i.test(body.fileName)
    ? `${body.fileName.replace(/\.[^.]+$/, '')}.jpg`
    : body.fileName

  const stored = await useObjectStorage().put(
    buildStorageKey(auth.companyId, body.category, fileName),
    bytes,
    mimeType,
  )

  const [doc] = await db
    .insert(documents)
    .values({
      companyId: auth.companyId,
      category: body.category,
      fileName,
      mimeType,
      sizeBytes: stored.size,
      storageKey: stored.key,
      checksum: stored.checksum,
      tripId: body.tripId ?? null,
      containerId: containerId ?? null,
      chassisId: chassisId ?? null,
      locationId: body.locationId ?? null,
      ocrStatus: 'NOT_IMPLEMENTED',
      uploadedByUserId: auth.userId,
    })
    .returning(returnedColumns)

  return { document: doc }
})
