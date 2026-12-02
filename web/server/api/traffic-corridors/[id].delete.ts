import { eq } from 'drizzle-orm'
import { trafficCorridors } from '../../database/schema'
import { loadCorridor } from '../../services/traffic-corridors'
import { requireCorridorAccess } from '../../utils/corridor-access'

/** Removes a corridor and its history. Its creator or an admin may. */
export default defineEventHandler(async (event) => {
  const { auth, db, viewer } = await requireCorridorAccess(event)
  const corridor = await loadCorridor(db, auth.companyId, getRouterParam(event, 'id') ?? '')
  if (!corridor) throw createError({ statusCode: 404, statusMessage: 'Corridor not found.' })
  if (!viewer.isAdmin && corridor.createdByUserId !== viewer.userId) {
    throw createError({ statusCode: 403, statusMessage: 'Only the person who added this corridor or a dispatcher can remove it.' })
  }
  await db.delete(trafficCorridors).where(eq(trafficCorridors.id, corridor.id))
  return { ok: true }
})
