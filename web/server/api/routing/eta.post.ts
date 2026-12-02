import { z } from 'zod'
import { buildTruckRoute } from '../../services/traffic-corridors'
import { ValhallaError } from '../../services/valhalla'
import { loadRoutingConfig } from '../../utils/routing-settings'
import { requireAuth } from '../../utils/session'

const point = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
})

const schema = z.object({ from: point, to: point })

/**
 * Truck distance and time to a stop, for the phone's trip countdown. Built by
 * this server's Valhalla with the company truck profile (no traffic), so the
 * phone never asks an outside service. The phone asks about once a minute and
 * falls back to its own estimate when this is unavailable.
 */
export default defineEventHandler(async (event) => {
  await requireAuth(event)
  const body = await readValidatedJson(event, schema)
  const config = await loadRoutingConfig(useDb())
  try {
    const route = await buildTruckRoute(config, [
      { label: 'Here', ...body.from },
      { label: 'Stop', ...body.to },
    ])
    return { meters: route.lengthMeters, seconds: route.durationSeconds }
  }
  catch (error) {
    if (error instanceof ValhallaError) throw createError({ statusCode: 503, statusMessage: error.message })
    throw error
  }
})
