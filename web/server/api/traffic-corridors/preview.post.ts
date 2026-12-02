import { buildTruckRoute } from '../../services/traffic-corridors'
import { ValhallaError } from '../../services/valhalla'
import { requireCorridorAccess, routeSchema } from '../../utils/corridor-access'

/**
 * The truck route a new corridor would follow, from Valhalla with the
 * company's truck profile. Free: it never calls Google, so people can try as
 * many routes as they like before saving one.
 */
export default defineEventHandler(async (event) => {
  const { config } = await requireCorridorAccess(event)
  const body = await readValidatedJson(event, routeSchema)
  try {
    const route = await buildTruckRoute(config, [body.origin, ...body.via, body.destination])
    return { route }
  }
  catch (error) {
    if (error instanceof ValhallaError) throw createError({ statusCode: error.status >= 500 ? 503 : 422, statusMessage: error.message })
    throw error
  }
})
