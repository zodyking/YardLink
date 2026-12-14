import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { drivers, locations, trips } from '../database/schema'
import type { Trip } from '../database/schema'
import type { Database } from '../utils/db'
import type { AuthContext } from '../utils/session'
import { eventExists, recordEvent } from './events'
import { assertNoLiveDriverTrip, loadOwnedTrip } from './movements'
import { nextTripReference } from './activePool'

/**
 * The driver's clock for a trip: Start Trip stamps leaving the pickup,
 * Arrive stamps reaching the drop-off. The phone does both on its own from
 * GPS (leaving the pickup's circle, entering the drop-off's) and the buttons
 * remain for a site with no circle. The time card reads its in and out times
 * from these.
 */

type Gps = { latitude: number, longitude: number, accuracyMeters?: number } | null | undefined

export type ClockSource = 'button' | 'geofence'

type ClockInput = {
  eventId: string
  tripId: string
  gps?: Gps
  /** When it happened, for a crossing the phone reports late. Defaults to now. */
  at?: Date | null
  source?: ClockSource
}

/** A reported time, kept between the start of the trip and now. */
function clockTime(at: Date | null | undefined, earliest: Date, now: Date): Date {
  if (!at || Number.isNaN(at.getTime())) return now
  if (at.getTime() > now.getTime()) return now
  return at.getTime() < earliest.getTime() ? earliest : at
}

const MOVING = ['IN_TRANSIT', 'DROPOFF_IN_PROGRESS'] as const

/** Start Trip: the driver is leaving the pickup with the equipment. */
export async function dispatchTrip(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: ClockInput,
): Promise<Trip> {
  return db.transaction(async (tx) => {
    const trip = await loadOwnedTrip(tx, auth, input.tripId)
    if (await eventExists(tx, auth.companyId, input.eventId) || trip.dispatchedAt) return trip
    if (!(MOVING as readonly string[]).includes(trip.status)) {
      throw createError({ statusCode: 409, statusMessage: 'Finish the pickup before starting the trip.' })
    }

    const now = clockTime(input.at, trip.pickedUpAt ?? trip.createdAt, new Date())
    await recordEvent(tx, {
      id: input.eventId,
      companyId: auth.companyId,
      containerId: trip.containerId,
      eventType: 'DEPARTED',
      occurredAt: now,
      actorUserId: auth.userId,
      actorDriverId: auth.driverId,
      tripId: trip.id,
      locationId: trip.originLocationId,
      chassisId: trip.chassisId,
      gps: input.gps ?? null,
      payload: { source: input.source ?? 'button', kind: trip.kind },
    })

    const [updated] = await tx
      .update(trips)
      .set({ dispatchedAt: now, updatedAt: new Date(), version: sql`${trips.version} + 1` })
      .where(eq(trips.id, trip.id))
      .returning()
    return updated!
  })
}

/** Arrive: the driver reached the drop-off. The drop-off itself comes after. */
export async function arriveTrip(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: ClockInput,
): Promise<Trip> {
  return db.transaction(async (tx) => {
    const trip = await loadOwnedTrip(tx, auth, input.tripId)
    if (await eventExists(tx, auth.companyId, input.eventId) || trip.arrivedAt) return trip
    if (!(MOVING as readonly string[]).includes(trip.status)) {
      throw createError({ statusCode: 409, statusMessage: 'This trip is not on the road.' })
    }
    if (!trip.destinationLocationId) {
      throw createError({ statusCode: 422, statusMessage: 'Set the drop-off before arriving.' })
    }

    const now = clockTime(input.at, trip.dispatchedAt ?? trip.pickedUpAt ?? trip.createdAt, new Date())
    await recordEvent(tx, {
      id: input.eventId,
      companyId: auth.companyId,
      containerId: trip.containerId,
      eventType: 'ARRIVED',
      occurredAt: now,
      actorUserId: auth.userId,
      actorDriverId: auth.driverId,
      tripId: trip.id,
      locationId: trip.destinationLocationId,
      chassisId: trip.chassisId,
      gps: input.gps ?? null,
      payload: { source: input.source ?? 'button', kind: trip.kind },
    })

    const [updated] = await tx
      .update(trips)
      .set({
        arrivedAt: now,
        // Arriving means the trip was under way, even if Start Trip was skipped.
        status: 'DROPOFF_IN_PROGRESS',
        updatedAt: new Date(),
        version: sql`${trips.version} + 1`,
      })
      .where(eq(trips.id, trip.id))
      .returning()
    return updated!
  })
}

/**
 * A bobtail: the tractor alone, from one place to another. It starts already
 * on the road, so starting it is the dispatch.
 */
export async function startBobtail(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: { eventId: string, originLocationId: string, destinationLocationId?: string | null, gps?: Gps },
): Promise<Trip> {
  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const [existing] = await tx
        .select()
        .from(trips)
        .where(and(eq(trips.companyId, auth.companyId), eq(trips.driverId, auth.driverId), eq(trips.kind, 'BOBTAIL')))
        .orderBy(sql`${trips.createdAt} desc`)
        .limit(1)
      if (existing) return existing
    }

    await assertNoLiveDriverTrip(tx, auth)
    if (input.destinationLocationId && input.destinationLocationId === input.originLocationId) {
      throw createError({ statusCode: 422, statusMessage: 'Pick a different place to go.' })
    }
    const ids = [input.originLocationId, input.destinationLocationId].filter((id): id is string => Boolean(id))
    const found = await tx
      .select({ id: locations.id })
      .from(locations)
      .where(and(eq(locations.companyId, auth.companyId), inArray(locations.id, ids), isNull(locations.deletedAt)))
    if (found.length !== ids.length) {
      throw createError({ statusCode: 404, statusMessage: 'Location not found.' })
    }

    const now = new Date()
    const reference = await nextTripReference(tx, auth.companyId)
    const [trip] = await tx
      .insert(trips)
      .values({
        companyId: auth.companyId,
        reference,
        driverId: auth.driverId,
        containerId: null,
        chassisId: null,
        kind: 'BOBTAIL',
        originLocationId: input.originLocationId,
        destinationLocationId: input.destinationLocationId ?? null,
        status: 'IN_TRANSIT',
        isLoaded: false,
        dispatchedAt: now,
      })
      .returning()

    await recordEvent(tx, {
      id: input.eventId,
      companyId: auth.companyId,
      containerId: null,
      eventType: 'DEPARTED',
      occurredAt: now,
      actorUserId: auth.userId,
      actorDriverId: auth.driverId,
      tripId: trip!.id,
      locationId: input.originLocationId,
      gps: input.gps ?? null,
      payload: { source: 'button', kind: 'BOBTAIL', reference },
    })

    await tx
      .update(drivers)
      .set({ status: 'ON_TRIP', updatedAt: now })
      .where(eq(drivers.id, auth.driverId))

    return trip!
  })
}
