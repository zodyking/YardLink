import { z } from 'zod'
import { dispatchTrip } from '../../../services/trip-clock'
import { syncTodayTimeCardQuietly } from '../../../services/time-cards'
import { requireDriver } from '../../../utils/session'

const schema = z.object({
  eventId: z.string().uuid('An idempotency key is required.'),
  gps: z.object({
    latitude: z.number(),
    longitude: z.number(),
    accuracyMeters: z.number().optional(),
  }).nullish(),
  /** Set by the phone when it saw the driver leave the pickup's circle. */
  automatic: z.boolean().optional(),
  /** When the phone saw the driver leave, if it is reporting late. */
  at: z.string().datetime().optional(),
})

/** Start Trip: stamp leaving the pickup, by the button or by the phone on its own. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const tripId = getRouterParam(event, 'id')
  if (!tripId) {
    throw createError({ statusCode: 400, statusMessage: 'Movement id is required.' })
  }
  const body = await readValidatedJson(event, schema)
  const db = useDb()
  const trip = await dispatchTrip(db, auth, {
    eventId: body.eventId,
    tripId,
    gps: body.gps,
    at: body.at ? new Date(body.at) : null,
    source: body.automatic ? 'geofence' : 'button',
  })
  afterResponse(event, 'time-card', () => syncTodayTimeCardQuietly(db, auth, new Date()))
  return { ok: true, trip }
})
