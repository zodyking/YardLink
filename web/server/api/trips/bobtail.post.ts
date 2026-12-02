import { z } from 'zod'
import { startBobtail } from '../../services/trip-clock'
import { syncTodayTimeCardQuietly } from '../../services/time-cards'
import { requireDriver } from '../../utils/session'

const schema = z.object({
  eventId: z.string().uuid('An idempotency key is required.'),
  originLocationId: z.string().uuid('Pick where you are leaving from.'),
  destinationLocationId: z.string().uuid().nullish(),
  gps: z.object({
    latitude: z.number(),
    longitude: z.number(),
    accuracyMeters: z.number().optional(),
  }).nullish(),
})

/** Start a bobtail: the tractor alone, leaving now. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const body = await readValidatedJson(event, schema)
  const db = useDb()
  const trip = await startBobtail(db, auth, body)
  afterResponse(event, 'time-card', () => syncTodayTimeCardQuietly(db, auth, trip.createdAt))
  return { ok: true, trip }
})
