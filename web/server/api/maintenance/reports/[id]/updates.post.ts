import { z } from 'zod'
import { DEFECT_ACTIONS } from '#shared/utils/maintenance'
import { applyMaintenanceUpdate } from '../../../../services/maintenance'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const schema = z.object({
  /** Empty for a note on the whole ticket. */
  defectId: z.string().uuid().nullish(),
  action: z.enum(DEFECT_ACTIONS),
  note: z.string().trim().max(1000).nullish().transform(v => v || null),
  photoIds: z.array(z.string().uuid()).max(12).default([]),
})

/**
 * Move a defect along: in the shop, repaired, checked by the driver, or
 * sent back as still needing work. Photos of the repair (or of what is
 * still wrong) ride along with the update.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id || !UUID_RE.test(id)) throw createError({ statusCode: 400, statusMessage: 'Report id is required.' })

  const body = await readValidatedJson(event, schema)
  return applyMaintenanceUpdate(useDb(), auth, id, {
    defectId: body.defectId ?? null,
    action: body.action,
    note: body.note,
    photoIds: body.photoIds,
  })
})
