import { z } from 'zod'
import { uploadMaintenancePhoto } from '../../../services/maintenance'

const schema = z.object({
  /** `data:image/jpeg;base64,…`, the same shape every camera capture takes. */
  dataUrl: z.string().min(32).max(36_000_000),
})

/**
 * Save one photo of damage or of a repair. It stays unattached, visible only
 * to the person who took it, until the report or update that uses it is sent.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const body = await readValidatedJson(event, schema)
  return uploadMaintenancePhoto(useDb(), auth, body.dataUrl)
})
