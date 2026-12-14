import { z } from 'zod'
import { arriveFromGeofence } from '../../services/arrivals'
import { syncTodayTimeCardQuietly } from '../../services/time-cards'
import { requireDriver } from '../../utils/session'

const schema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyMeters: z.number().nullish(),
  /** When the phone settled inside — it may have been offline since. */
  at: z.string().datetime().optional(),
})

/** The phone is inside the live trip's drop-off: record the arrival. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const body = await readValidatedJson(event, schema)
  const db = useDb()

  const at = body.at ? new Date(body.at) : new Date()
  const arrived = await arriveFromGeofence(db, auth, {
    latitude: body.latitude,
    longitude: body.longitude,
    accuracyMeters: body.accuracyMeters ?? null,
    at: Number.isNaN(at.getTime()) ? new Date() : at,
  })
  if (!arrived) return { arrived: false as const }

  afterResponse(event, 'time-card', () => syncTodayTimeCardQuietly(db, auth, new Date()))
  return {
    arrived: true as const,
    tripId: arrived.tripId,
    locationName: arrived.locationName,
    arrivedAt: arrived.arrivedAt.toISOString(),
  }
})
