import { and, eq, inArray } from 'drizzle-orm'
import { calendarDateInZone } from '#shared/utils/sms-task'
import { driverDayStarts, locations } from '../database/schema'
import type { DbExecutor } from '../utils/db'
import { companyTimezone } from './tasks'

export interface DayStart {
  day: string
  locationId: string
  locationName: string
}

/** Today's company calendar day, and where the driver said they started it. */
export async function todayStart(db: DbExecutor, companyId: string, driverId: string) {
  const day = calendarDateInZone(new Date(), await companyTimezone(db, companyId))
  const [start] = await dayStarts(db, companyId, driverId, [day])
  return { day, start: start ?? null }
}

export async function dayStarts(db: DbExecutor, companyId: string, driverId: string, days: string[]): Promise<DayStart[]> {
  if (!days.length) return []
  return db
    .select({ day: driverDayStarts.day, locationId: driverDayStarts.locationId, locationName: locations.name })
    .from(driverDayStarts)
    .innerJoin(locations, eq(locations.id, driverDayStarts.locationId))
    .where(and(
      eq(driverDayStarts.companyId, companyId),
      eq(driverDayStarts.driverId, driverId),
      inArray(driverDayStarts.day, days),
    ))
}
