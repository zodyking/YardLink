import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { trafficCorridors } from '../../database/schema'
import { corridorDetail, loadCorridor } from '../../services/traffic-corridors'
import { requireCorridorAccess } from '../../utils/corridor-access'

const schema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  /** Paused corridors aren't checked and don't count toward the interval math. */
  enabled: z.boolean().optional(),
})

/** Rename or pause a corridor. Its creator or an admin may. */
export default defineEventHandler(async (event) => {
  const { auth, db, timeZone, viewer } = await requireCorridorAccess(event)
  const body = await readValidatedJson(event, schema)
  const corridor = await loadCorridor(db, auth.companyId, getRouterParam(event, 'id') ?? '')
  if (!corridor) throw createError({ statusCode: 404, statusMessage: 'Corridor not found.' })
  if (!viewer.isAdmin && corridor.createdByUserId !== viewer.userId) {
    throw createError({ statusCode: 403, statusMessage: 'Only the person who added this corridor or a dispatcher can change it.' })
  }

  const patch: Partial<typeof trafficCorridors.$inferInsert> = { updatedAt: new Date() }
  if (body.name !== undefined) patch.name = body.name
  if (body.enabled !== undefined) patch.enabled = body.enabled
  await db.update(trafficCorridors).set(patch).where(eq(trafficCorridors.id, corridor.id))

  const updated = await loadCorridor(db, auth.companyId, corridor.id)
  return corridorDetail(db, updated!, viewer, 'day', timeZone)
})
