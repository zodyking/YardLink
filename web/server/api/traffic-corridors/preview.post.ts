import { buildCorridorRoute, matchRouteSensors } from '../../services/traffic-corridors'
import { ValhallaError } from '../../services/valhalla'
import { requireCorridorAccess, routeSchema } from '../../utils/corridor-access'

/**
 * The truck route a new corridor would follow, from Valhalla with the
 * company's truck profile. Free: it never calls Google, so people can try as
 * many routes as they like before saving one. Also reports how much of the
 * route the free NYC DOT sensors cover.
 */
export default defineEventHandler(async (event) => {
  const { config } = await requireCorridorAccess(event)
  const body = await readValidatedJson(event, routeSchema)
  try {
    const route = await buildCorridorRoute(config, [body.origin, ...body.via, body.destination])
    // How much of it NYC DOT sensors cover, so the free source can be offered.
    // Null when the traffic engine isn't running or hasn't read sensors yet.
    let sensorCoverage: number | null = null
    try {
      const matched = await matchRouteSensors(config, route.geometry, route.lengthMeters)
      sensorCoverage = matched.sensorsKnown ? matched.coverage : null
    }
    catch {
      sensorCoverage = null
    }
    return { route, sensorCoverage }
  }
  catch (error) {
    if (error instanceof ValhallaError) throw createError({ statusCode: error.status >= 500 ? 503 : 422, statusMessage: error.message })
    throw error
  }
})
