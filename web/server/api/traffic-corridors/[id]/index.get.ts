import { z } from 'zod'
import { corridorDetail, loadCorridor } from '../../../services/traffic-corridors'
import { requireCorridorAccess } from '../../../utils/corridor-access'

const querySchema = z.object({
  range: z.enum(['day', 'week']).default('day'),
})

/** One corridor: map line with colored stretches, latest reading, chart history and hour-of-day averages. Never calls Google. */
export default defineEventHandler(async (event) => {
  const { auth, db, timeZone, viewer } = await requireCorridorAccess(event)
  const { range } = readValidatedQuery(event, querySchema)
  const corridor = await loadCorridor(db, auth.companyId, getRouterParam(event, 'id') ?? '')
  if (!corridor) throw createError({ statusCode: 404, statusMessage: 'Corridor not found.' })
  return corridorDetail(db, corridor, viewer, range, timeZone)
})
