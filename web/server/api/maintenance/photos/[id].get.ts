import { loadMaintenancePhoto } from '../../../services/maintenance'
import { useObjectStorage } from '../../../services/storage'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Photo bytes, behind the signed-in session. Never a public URL. */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id || !UUID_RE.test(id)) throw createError({ statusCode: 400, statusMessage: 'Photo id is required.' })

  const photo = await loadMaintenancePhoto(useDb(), auth, id)
  if (!photo) throw createError({ statusCode: 404, statusMessage: 'Photo not found.' })

  const body = await useObjectStorage().get(photo.storageKey)
  setHeader(event, 'Content-Type', photo.mimeType || 'application/octet-stream')
  setHeader(event, 'Content-Disposition', 'inline; filename="maintenance-photo.jpg"')
  setHeader(event, 'Cache-Control', 'private, max-age=3600')
  setHeader(event, 'Content-Length', String(body.byteLength))
  return body
})
