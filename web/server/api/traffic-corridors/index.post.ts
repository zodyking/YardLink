import { count, eq } from 'drizzle-orm'
import { z } from 'zod'
import { CORRIDOR_MAX_PER_COMPANY, truckProfileKey } from '#shared/utils/traffic-corridors'
import { trafficCorridors } from '../../database/schema'
import { buildTruckRoute, checkCorridor, corridorDetail, loadCorridor } from '../../services/traffic-corridors'
import { ValhallaError } from '../../services/valhalla'
import { requireCorridorAccess, routeSchema } from '../../utils/corridor-access'

const schema = routeSchema.extend({
  name: z.string().trim().min(1, 'Name the corridor.').max(80),
})

/**
 * Saves a corridor watch: Valhalla builds its truck route, then one Google
 * check runs right away so the new card isn't empty until the next interval.
 * That first check is what the 10% kept back from the free allowance covers.
 */
export default defineEventHandler(async (event) => {
  const { auth, db, config, timeZone, viewer } = await requireCorridorAccess(event)
  const body = await readValidatedJson(event, schema)

  const [existing] = await db.select({ value: count() }).from(trafficCorridors).where(eq(trafficCorridors.companyId, auth.companyId))
  if (Number(existing?.value ?? 0) >= CORRIDOR_MAX_PER_COMPANY) {
    throw createError({ statusCode: 422, statusMessage: `A company can watch up to ${CORRIDOR_MAX_PER_COMPANY} corridors. Remove one first.` })
  }

  let route
  try {
    route = await buildTruckRoute(config, [body.origin, ...body.via, body.destination])
  }
  catch (error) {
    if (error instanceof ValhallaError) throw createError({ statusCode: error.status >= 500 ? 503 : 422, statusMessage: error.message })
    throw error
  }

  const [created] = await db.insert(trafficCorridors).values({
    companyId: auth.companyId,
    name: body.name,
    origin: body.origin,
    destination: body.destination,
    via: body.via,
    geometry: route.geometry,
    lengthMeters: route.lengthMeters,
    truckFreeFlowSeconds: route.durationSeconds,
    routeProfileKey: truckProfileKey(config.truckProfile),
    createdByUserId: auth.userId,
  }).returning()

  if (config.googleMapsApiKey) {
    try {
      await checkCorridor(db, created!.id, config)
    }
    catch {
      // Saved either way; the error shows on the corridor and the schedule retries it.
    }
  }

  const corridor = await loadCorridor(db, auth.companyId, created!.id)
  return corridorDetail(db, corridor!, viewer, 'day', timeZone)
})
