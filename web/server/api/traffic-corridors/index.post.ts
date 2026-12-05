import { count, eq } from 'drizzle-orm'
import { z } from 'zod'
import { CORRIDOR_MAX_PER_COMPANY, allowedCorridorSources, truckProfileKey } from '#shared/utils/traffic-corridors'
import { trafficCorridors } from '../../database/schema'
import { buildCorridorRoute, checkCorridor, corridorDetail, engineCorridorBody, loadCorridor, matchRouteSensors, syncSensorCorridors } from '../../services/traffic-corridors'
import { TrafficEngineError, useTrafficEngine } from '../../services/traffic-engine'
import { ValhallaError } from '../../services/valhalla'
import { corridorSourceSchema, requireCorridorAccess, routeSchema } from '../../utils/corridor-access'

const schema = routeSchema.extend({
  name: z.string().trim().min(1, 'Name the corridor.').max(80),
  source: corridorSourceSchema,
})

/**
 * Saves a corridor watch: Valhalla builds its truck route. A GOOGLE corridor
 * gets one Google check right away so the card isn't empty until the next
 * interval (the 10% kept back from the free allowance covers it). A SENSORS
 * corridor is matched to the NYC DOT links along it and handed to the
 * Traffic Engine; it costs nothing.
 */
export default defineEventHandler(async (event) => {
  const { auth, db, config, timeZone, viewer } = await requireCorridorAccess(event)
  const body = await readValidatedJson(event, schema)

  const allowed = allowedCorridorSources(config.trafficSource, Boolean(config.googleMapsApiKey))
  if (body.source === 'SENSORS' && !allowed.sensors) {
    throw createError({ statusCode: 422, statusMessage: 'This company uses Google for corridor traffic. Pick Google as the source.' })
  }
  if (body.source === 'GOOGLE' && !allowed.google) {
    throw createError({
      statusCode: 422,
      statusMessage: config.trafficSource === 'SENSORS'
        ? 'This company uses the free NYC DOT sensors for corridor traffic, not Google.'
        : 'Google needs a Maps key in Settings first. Use the NYC DOT sensors instead.',
    })
  }

  const [existing] = await db.select({ value: count() }).from(trafficCorridors).where(eq(trafficCorridors.companyId, auth.companyId))
  if (Number(existing?.value ?? 0) >= CORRIDOR_MAX_PER_COMPANY) {
    throw createError({ statusCode: 422, statusMessage: `A company can watch up to ${CORRIDOR_MAX_PER_COMPANY} corridors. Remove one first.` })
  }

  let route
  try {
    route = await buildCorridorRoute(config, [body.origin, ...body.via, body.destination])
  }
  catch (error) {
    if (error instanceof ValhallaError) throw createError({ statusCode: error.status >= 500 ? 503 : 422, statusMessage: error.message })
    throw error
  }

  // SENSORS: find the NYC DOT links along the route and give the engine its copy first.
  let engineCorridorId: number | null = null
  let sensorMatches: unknown[] = []
  let sensorCoverage: number | null = null
  if (body.source === 'SENSORS') {
    try {
      const matched = await matchRouteSensors(config, route.geometry, route.lengthMeters)
      if (!matched.matches.length) {
        throw createError({ statusCode: 422, statusMessage: matched.sensorsKnown ? 'No NYC DOT sensors lie along this route. Use Google for live traffic instead.' : 'The traffic engine has not read the NYC DOT sensors yet. Try again in a few minutes.' })
      }
      const engine = useTrafficEngine(config.engineUrl)
      engineCorridorId = (await engine.createCorridor(engineCorridorBody(body.name, route.geometry, matched.matches))).id
      sensorMatches = matched.matches
      sensorCoverage = matched.coverage
      await engine.refreshCorridor(engineCorridorId).catch(() => {})
    }
    catch (error) {
      if (error instanceof TrafficEngineError) throw createError({ statusCode: 503, statusMessage: error.message })
      throw error
    }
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
    source: body.source,
    engineCorridorId,
    sensorMatches,
    sensorCoverage,
    createdByUserId: auth.userId,
  }).returning()

  if (body.source === 'SENSORS') {
    await syncSensorCorridors(db, config, [created!.id]).catch(() => {})
  }
  else if (config.googleMapsApiKey) {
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
