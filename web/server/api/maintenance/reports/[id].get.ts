import { loadMaintenanceDetail, maintenanceScope } from '../../../services/maintenance'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One ticket: the inspection, every defect with its photos, and its history. */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id || !UUID_RE.test(id)) throw createError({ statusCode: 400, statusMessage: 'Report id is required.' })

  const detail = await loadMaintenanceDetail(useDb(), maintenanceScope(auth), id)
  if (!detail) throw createError({ statusCode: 404, statusMessage: 'Report not found.' })
  return detail
})
