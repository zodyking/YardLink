import { and, eq, sql } from 'drizzle-orm'
import { locations, tripArrivals, trips } from '../database/schema'
import type { Database } from '../utils/db'
import type { AuthContext } from '../utils/session'
import { LIVE_TRIP_STATUSES } from './movements'
import { arriveTrip } from './trip-clock'
import { parseCoord, withinRadius } from '#shared/utils/geo'

/**
 * Arrivals from GPS.
 *
 * The phone watches the circle around the live trip's drop-off. When it
 * settles inside, it tells the server, and the arrival is recorded at once,
 * stamped at the crossing, exactly as if the driver had tapped Arrive. Each
 * one is also logged in trip_arrivals with the fix it was based on.
 */

export type ArrivalFix = {
  latitude: number
  longitude: number
  accuracyMeters?: number | null
  at?: Date | null
}

/** Leeway on the circle for a fix's own uncertainty, capped so a wild fix can't arrive from afar. */
const ACCURACY_ALLOWANCE_M = 150

/**
 * The phone is inside the drop-off's circle. Records the arrival and returns
 * where, or null when there was nothing to record.
 */
export async function arriveFromGeofence(
  db: Database,
  auth: AuthContext & { driverId: string },
  fix: ArrivalFix,
): Promise<{ tripId: string, locationName: string, arrivedAt: Date } | null> {
  const [trip] = await db
    .select({
      id: trips.id,
      status: trips.status,
      arrivedAt: trips.arrivedAt,
      dispatchedAt: trips.dispatchedAt,
      originLocationId: trips.originLocationId,
      destinationLocationId: trips.destinationLocationId,
    })
    .from(trips)
    .where(and(
      eq(trips.companyId, auth.companyId),
      eq(trips.driverId, auth.driverId),
      sql`${trips.status} in ${LIVE_TRIP_STATUSES}`,
    ))
    .orderBy(sql`${trips.createdAt} desc`)
    .limit(1)
  if (!trip?.destinationLocationId || trip.arrivedAt) return null
  // Still at the pickup: the box isn't on the road yet.
  if (trip.status === 'PICKUP_IN_PROGRESS') return null
  // A round trip starts inside its own drop-off; only count the return.
  if (trip.originLocationId === trip.destinationLocationId && !trip.dispatchedAt) return null

  const [site] = await db
    .select({
      id: locations.id,
      name: locations.name,
      latitude: locations.latitude,
      longitude: locations.longitude,
      arrivalRadiusM: locations.arrivalRadiusM,
    })
    .from(locations)
    .where(eq(locations.id, trip.destinationLocationId))
    .limit(1)
  if (!site) return null

  // A pinned site is checked here. One with no pin was found by the phone
  // from its address, so the phone's own check stands.
  const latitude = parseCoord(site.latitude)
  const longitude = parseCoord(site.longitude)
  if (latitude != null && longitude != null) {
    const slack = Math.min(ACCURACY_ALLOWANCE_M, Math.max(0, fix.accuracyMeters ?? 0))
    if (!withinRadius(fix, { latitude, longitude }, (site.arrivalRadiusM ?? 180) + slack)) return null
  }

  const eventId = crypto.randomUUID()
  const arrived = await arriveTrip(db, auth, {
    eventId,
    tripId: trip.id,
    gps: { latitude: fix.latitude, longitude: fix.longitude, accuracyMeters: fix.accuracyMeters ?? undefined },
    at: fix.at ?? null,
    source: 'geofence',
  })
  const arrivedAt = arrived.arrivedAt ?? new Date()

  await db
    .insert(tripArrivals)
    .values({
      companyId: auth.companyId,
      tripId: trip.id,
      driverId: auth.driverId,
      locationId: site.id,
      enteredAt: arrivedAt,
      autoAt: arrivedAt,
      latitude: String(fix.latitude),
      longitude: String(fix.longitude),
      accuracyMeters: fix.accuracyMeters ?? null,
      settledAt: new Date(),
      outcome: 'AUTO',
      eventId,
    })
    .onConflictDoNothing({ target: [tripArrivals.tripId, tripArrivals.locationId] })

  return { tripId: trip.id, locationName: site.name, arrivedAt }
}
