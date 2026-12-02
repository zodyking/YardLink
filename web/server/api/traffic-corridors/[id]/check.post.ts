import { checkCorridor, corridorDetail, loadCorridor } from '../../../services/traffic-corridors'
import { requireCorridorAccess } from '../../../utils/corridor-access'

/**
 * Dispatcher-only "Check now": one Google request outside the schedule (a
 * sensor corridor just reads the engine's latest, which is free).
 * Admin-only so drivers refreshing on the road can't eat into the free
 * allowance; the schedule already keeps every card current.
 */
export default defineEventHandler(async (event) => {
  const { auth, db, config, timeZone, viewer } = await requireCorridorAccess(event)
  if (!viewer.isAdmin) throw createError({ statusCode: 403, statusMessage: 'Only dispatchers can check a corridor outside its schedule.' })
  const corridor = await loadCorridor(db, auth.companyId, getRouterParam(event, 'id') ?? '')
  if (!corridor) throw createError({ statusCode: 404, statusMessage: 'Corridor not found.' })
  if (corridor.source === 'GOOGLE' && config.trafficSource === 'SENSORS') {
    throw createError({ statusCode: 409, statusMessage: 'Google checks are off: Settings uses the NYC DOT sensors only.' })
  }
  try {
    await checkCorridor(db, corridor.id, config)
  }
  catch (error) {
    throw createError({ statusCode: 502, statusMessage: error instanceof Error ? error.message : 'The check failed.' })
  }
  const updated = await loadCorridor(db, auth.companyId, corridor.id)
  return corridorDetail(db, updated!, viewer, 'day', timeZone)
})
