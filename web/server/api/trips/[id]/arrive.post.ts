import { z } from 'zod'
import { arriveTrip } from '../../../services/trip-clock'
import { syncTodayTimeCardQuietly } from '../../../services/time-cards'
import { requireDriver } from '../../../utils/session'

const schema = z.object({
  eventId: z.string().uuid('An idempotency key is required.'),
  gps: z.object({
    latitude: z.number(),
    longitude: z.number(),
    accuracyMeters: z.number().optional(),
  }).nullish(),
})

/** Arrive: stamp reaching the drop-off. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const tripId = getRouterParam(event, 'id')
  if (!tripId) {
    throw createError({ statusCode: 400, statusMessage: 'Movement id is required.' })
  }
  const body = await readValidatedJson(event, schema)
  const db = useDb()
  const trip = await arriveTrip(db, auth, { ...body, tripId })
  afterResponse(event, 'time-card', () => syncTodayTimeCardQuietly(db, auth, new Date()))
  return { ok: true, trip }
})
