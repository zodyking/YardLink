import { z } from 'zod'
import { retakeDocumentPhoto } from '../../../services/document-scan'
import { assertUploadAllowed } from '../../../services/storage'
import { requireAuth } from '../../../utils/session'

const schema = z.object({
  dataUrl: z.string().min(32).max(36_000_000),
  /** The phone's document scanner already cut the page out. */
  cropped: z.boolean().optional(),
})

const DATA_URL_RE = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/

/**
 * Retake: a new photo for a saved document, cleaned up like any upload. The
 * document keeps its kind, name and links; the old picture is replaced.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id) throw createError({ statusCode: 400, statusMessage: 'Document id is required.' })
  const body = await readValidatedJson(event, schema)
  const match = DATA_URL_RE.exec(body.dataUrl)
  if (!match) throw createError({ statusCode: 422, statusMessage: 'The photo could not be read.' })
  const mimeType = match[1]!.toLowerCase()
  const bytes = Buffer.from(match[2]!, 'base64')
  assertUploadAllowed(mimeType, bytes.byteLength)

  const document = await retakeDocumentPhoto(useDb(), auth.companyId, id, { bytes, mimeType, cropped: body.cropped })
  if (!document) throw createError({ statusCode: 404, statusMessage: 'Document not found.' })
  return { document }
})
