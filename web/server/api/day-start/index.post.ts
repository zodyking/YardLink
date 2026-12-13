import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { driverDayStarts, locations } from '../../database/schema'
import { todayStart } from '../../services/day-starts'
import { requireDriver } from '../../utils/session'

const schema = z.object({
  locationId: z.string().uuid('Pick where you are starting.'),
})

/** Sets (or corrects) where the driver started today. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const body = await readValidatedJson(event, schema)
  const db = useDb()

  const [place] = await db.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.id, body.locationId), eq(locations.companyId, auth.companyId)))
    .limit(1)
  if (!place) throw createError({ statusCode: 404, statusMessage: 'That location is not in your company.' })

  const { day } = await todayStart(db, auth.companyId, auth.driverId)
  await db.insert(driverDayStarts)
    .values({ companyId: auth.companyId, driverId: auth.driverId, day, locationId: place.id })
    .onConflictDoUpdate({
      target: [driverDayStarts.driverId, driverDayStarts.day],
      set: { locationId: place.id, updatedAt: new Date() },
    })
  return todayStart(db, auth.companyId, auth.driverId)
})
