import { z } from 'zod'
import { completeDropoff } from '../../../services/movements'
import { attachOpenTasksToTrip, companyTimezone } from '../../../services/tasks'
import { syncTodayTimeCardQuietly } from '../../../services/time-cards'
import { requireDriver } from '../../../utils/session'
import { calendarDateInZone } from '#shared/utils/sms-task'

const schema = z.object({
  eventId: z.string().uuid('An idempotency key is required.'),
  destinationLocationId: z.string().uuid('Select a drop-off location.'),
  retainChassis: z.boolean().default(false),
  isFinalRelease: z.boolean().optional(),
  notes: z.string().trim().max(2000).nullish(),
  /** Stop here but keep the equipment: ends this leg and starts the next. */
  intermediateStop: z.boolean().default(false),
  gps: z.object({
    latitude: z.number(),
    longitude: z.number(),
    accuracyMeters: z.number().optional(),
  }).nullish(),
})

/** Complete the drop-off and update the container's current state from events. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const tripId = getRouterParam(event, 'id')

  if (!tripId) {
    throw createError({ statusCode: 400, statusMessage: 'Movement id is required.' })
  }

  const body = await readValidatedJson(event, schema)
  const db = useDb()
  const result = await completeDropoff(db, auth, { ...body, tripId })
  // Linking tasks and the time card can wait until the driver has the answer.
  const at = result.trip.droppedOffAt ?? result.trip.completedAt ?? result.trip.createdAt
  afterResponse(event, 'tasks', async () => {
    const workDate = calendarDateInZone(at, await companyTimezone(db, auth.companyId))
    await attachOpenTasksToTrip(db, {
      companyId: auth.companyId,
      driverId: auth.driverId,
      tripId: result.trip.id,
      workDate,
      kinds: body.intermediateStop ? ['LOAD', 'EMPTY', 'WORK', 'NOTE'] : ['DROPOFF', 'LOAD', 'EMPTY', 'WORK', 'NOTE'],
    })
  })
  afterResponse(event, 'time-card', () => syncTodayTimeCardQuietly(db, auth, at))
  return result
})
