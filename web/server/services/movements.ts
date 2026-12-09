import { and, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import type { Database, DbExecutor } from '../utils/db'
import {
  chassis as chassisTable,
  containerEvents,
  containers,
  drivers,
  locations,
  tripGaps,
  trips,
} from '../database/schema'
import type { Container, Location, Trip } from '../database/schema'
import { claimContainerForPickup, nextTripReference, releasePickupClaim } from './activePool'
import { eventExists, recordEvent } from './events'
import { locationIdsAtSameAddress } from './location-sites'
import { claimCsxReleaseForTrip, confirmCsxReleaseForTrip, reopenCsxReleaseForTrip } from './csx-releases'
import type { AuthContext } from '../utils/session'
import { formatContainerNumber, normalizeContainerNumber } from '#shared/utils/iso6346'
import type { ContainerStatus, TripKind } from '#shared/utils/domain'
import { LOADED_SEAL_REQUIRED, missingLoadedSeal, sealForLoad } from '#shared/utils/seal'
import {
  containerStatusAfterDropoff,
  dropoffCompletesServiceLife,
} from '#shared/utils/service-life'

/**
 * Driver-owned pickup and drop-off orchestration (spec 6.2, 6.3).
 *
 * Every function here runs the whole state change — events plus denormalised
 * container fields plus trip status — inside a single transaction, and accepts
 * a client-generated event id so weak-network retries are idempotent.
 */

/** Trip statuses in which a driver still owns the movement. */
export const LIVE_TRIP_STATUSES = ['PICKUP_IN_PROGRESS', 'IN_TRANSIT', 'DROPOFF_IN_PROGRESS'] as const

/**
 * A real customer swap is one continuous visit: the driver drops the empty
 * and hooks the load (or the reverse) within minutes of each other, not a
 * pickup and a drop-off that merely share a `swapOfTripId` button tap from
 * sometime earlier. Generous enough to cover paperwork/traffic at the same
 * stop, tight enough to catch two trips that were never actually together.
 */
const SWAP_SAME_VISIT_MS = 3 * 60 * 60 * 1000

/**
 * Sweeps a driver's (or, for an admin, the whole company's) completed trips
 * for swap pairings that were never one visit -- the empty's drop-off and the
 * load's pickup far apart in time -- and clears the stale tag. The load's own
 * drop-off is hours later at the rail yard or port in any real swap, so it is
 * the empty's drop against the load's pickup that is compared. Safe to call
 * on any read path that shows trip history; it only ever removes a pairing,
 * never adds one.
 */
export async function reconcileSwapPairings(
  db: Database,
  companyId: string,
  driverId: string | null,
): Promise<void> {
  const scope = driverId
    ? and(eq(trips.companyId, companyId), eq(trips.driverId, driverId), isNotNull(trips.swapPairTripId), eq(trips.status, 'COMPLETED'), eq(trips.isLoaded, false))
    : and(eq(trips.companyId, companyId), isNotNull(trips.swapPairTripId), eq(trips.status, 'COMPLETED'), eq(trips.isLoaded, false))

  const empties = await db
    .select({ id: trips.id, swapPairTripId: trips.swapPairTripId, droppedOffAt: trips.droppedOffAt })
    .from(trips)
    .where(scope)

  const loadIds = empties.map(c => c.swapPairTripId).filter((id): id is string => Boolean(id))
  if (!loadIds.length) return

  const loads = await db
    .select({ id: trips.id, pickedUpAt: trips.pickedUpAt, status: trips.status })
    .from(trips)
    .where(inArray(trips.id, loadIds))
  const loadById = new Map(loads.map(p => [p.id, p]))

  const staleIds = new Set<string>()
  for (const empty of empties) {
    if (!empty.swapPairTripId || !empty.droppedOffAt) continue
    const load = loadById.get(empty.swapPairTripId)
    if (!load || load.status !== 'COMPLETED' || !load.pickedUpAt) continue
    if (Math.abs(empty.droppedOffAt.getTime() - load.pickedUpAt.getTime()) > SWAP_SAME_VISIT_MS) {
      staleIds.add(empty.id)
      staleIds.add(empty.swapPairTripId)
    }
  }

  if (staleIds.size) {
    await db
      .update(trips)
      .set({ swapPairTripId: null, updatedAt: new Date() })
      .where(inArray(trips.id, [...staleIds]))
  }
}

export interface StartPickupInput {
  eventId: string
  kind?: TripKind
  containerNumber?: string
  containerType?: Container['containerType']
  equipmentType?: Container['equipmentType']
  chassisId?: string | null
  originLocationId: string
  /** Empty inbound trip this load pickup is swapping against. */
  swapOfTripId?: string | null
  gps?: { latitude: number, longitude: number, accuracyMeters?: number } | null
}

export interface StartPickupResult {
  trip: Trip
  container: Container | null
  outcome: 'REUSE_ACTIVE' | 'REACTIVATE' | 'CREATE' | 'BARE_CHASSIS'
  replayed: boolean
}

/**
 * Activate a container and open a pickup-in-progress movement.
 *
 * This is the activation point described in spec 5.3: it happens as soon as the
 * driver confirms the identifier, before Confirm Pickup, so other drivers
 * immediately see the container is being worked.
 */
export async function startPickup(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: StartPickupInput,
): Promise<StartPickupResult> {
  if ((input.kind ?? 'CONTAINER') === 'BARE_CHASSIS') {
    return startBareChassisPickup(db, auth, input)
  }
  if (!input.containerNumber || !input.containerType) {
    throw createError({ statusCode: 422, statusMessage: 'Enter a container number.' })
  }
  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const replayed = await loadTripByEvent(tx, auth.companyId, input.eventId)
      if (replayed) return { ...replayed, outcome: 'REUSE_ACTIVE' as const, replayed: true }
    }

    const numberNormalized = normalizeContainerNumber(input.containerNumber)
    const [known] = numberNormalized
      ? await tx
          .select()
          .from(containers)
          .where(and(
            eq(containers.companyId, auth.companyId),
            eq(containers.numberNormalized, numberNormalized),
          ))
          .limit(1)
      : []

    if (known) {
      const [liveForContainer] = await tx
        .select()
        .from(trips)
        .where(and(
          eq(trips.companyId, auth.companyId),
          eq(trips.containerId, known.id),
          inArray(trips.status, [...LIVE_TRIP_STATUSES]),
        ))
        .limit(1)

      if (liveForContainer) {
        if (liveForContainer.driverId !== auth.driverId) {
          throw createError({
            statusCode: 409,
            statusMessage: 'This container already has an active movement with another driver.',
          })
        }
        if (liveForContainer.status === 'PICKUP_IN_PROGRESS') {
          return {
            trip: liveForContainer,
            container: known,
            outcome: 'REUSE_ACTIVE',
            replayed: true,
          }
        }
        throw createError({
          statusCode: 409,
          statusMessage: 'This container is already on an active movement. Finish or cancel it before starting another pickup.',
          data: { tripId: liveForContainer.id, reference: liveForContainer.reference },
        })
      }
    }

    const swapSource = input.swapOfTripId
      ? await loadSwapSourceTrip(tx, auth, input.swapOfTripId, input.originLocationId)
      : null

    if (swapSource?.swapPairTripId) {
      const [pair] = await tx.select().from(trips).where(eq(trips.id, swapSource.swapPairTripId)).limit(1)
      if (pair && pair.status === 'PICKUP_IN_PROGRESS' && pair.driverId === auth.driverId) {
        const [pairContainer] = pair.containerId
          ? await tx.select().from(containers).where(eq(containers.id, pair.containerId)).limit(1)
          : []
        return {
          trip: pair,
          container: pairContainer ?? null,
          outcome: 'REUSE_ACTIVE',
          replayed: true,
        }
      }
      throw createError({
        statusCode: 409,
        statusMessage: 'A swap is already open for this trip.',
        data: { tripId: swapSource.swapPairTripId },
      })
    }

    const driverLive = await tx
      .select()
      .from(trips)
      .where(and(
        eq(trips.companyId, auth.companyId),
        eq(trips.driverId, auth.driverId),
        inArray(trips.status, [...LIVE_TRIP_STATUSES]),
      ))

    const extraLive = swapSource
      ? driverLive.filter(row => row.id !== swapSource.id)
      : driverLive

    if (extraLive[0]) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Finish or cancel your current movement before starting another pickup.',
        data: { tripId: extraLive[0].id, reference: extraLive[0].reference },
      })
    }

    const claim = await claimContainerForPickup(tx, {
      companyId: auth.companyId,
      driverId: auth.driverId,
      userId: auth.userId,
      rawNumber: input.containerNumber,
      containerType: input.containerType,
      equipmentType: input.equipmentType,
    })

    const previousState = claim.outcome === 'REACTIVATE' ? 'INACTIVE' : claim.container.activePoolState
    const previousContainerStatus = claim.container.containerStatus

    const reference = await nextTripReference(tx, auth.companyId)
    const [trip] = await tx
      .insert(trips)
      .values({
        companyId: auth.companyId,
        reference,
        driverId: auth.driverId,
        containerId: claim.container.id,
        originLocationId: input.originLocationId,
        status: 'PICKUP_IN_PROGRESS',
        kind: 'CONTAINER',
        isLoaded: Boolean(swapSource),
        swapPairTripId: swapSource?.id ?? null,
      })
      .returning()

    if (!trip) {
      throw createError({ statusCode: 500, statusMessage: 'Could not open the movement.' })
    }

    if (swapSource) {
      await tx
        .update(trips)
        .set({ swapPairTripId: trip.id, updatedAt: new Date() })
        .where(eq(trips.id, swapSource.id))
    }

    await recordEvent(
      tx,
      {
        id: input.eventId,
        companyId: auth.companyId,
        containerId: claim.container.id,
        eventType: 'PICKUP_STARTED',
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId: trip.id,
        locationId: input.originLocationId,
        gps: input.gps,
        // Recorded so a cancellation can restore the exact prior pool state,
        // the chassis the box was parked on included.
        payload: {
          previousState,
          previousContainerStatus,
          previousChassisId: claim.container.currentChassisId ?? null,
          outcome: claim.outcome,
          reference,
        },
      },
      { activeMovementId: trip.id },
    )

    const release = await claimCsxReleaseForTrip(tx, {
      companyId: auth.companyId,
      originLocationId: input.originLocationId ?? null,
      containerNumber: claim.container.numberNormalized || claim.container.number,
      containerId: claim.container.id,
      tripId: trip.id,
    })
    if (release?.pickupNumber) {
      await tx
        .update(trips)
        .set({
          referenceNumbers: { ...trip.referenceNumbers, csxPickup: release.pickupNumber },
          updatedAt: new Date(),
        })
        .where(eq(trips.id, trip.id))
    }

    const [container] = await tx.select().from(containers).where(eq(containers.id, claim.container.id)).limit(1)
    const [freshTrip] = await tx.select().from(trips).where(eq(trips.id, trip.id)).limit(1)

    return { trip: freshTrip ?? trip, container: container!, outcome: claim.outcome, replayed: false }
  })
}

export async function assertNoLiveDriverTrip(
  tx: DbExecutor,
  auth: AuthContext & { driverId: string },
) {
  const [driverLive] = await tx
    .select()
    .from(trips)
    .where(and(
      eq(trips.companyId, auth.companyId),
      eq(trips.driverId, auth.driverId),
      inArray(trips.status, [...LIVE_TRIP_STATUSES]),
    ))
    .limit(1)

  if (driverLive) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Finish or cancel your current movement before starting another pickup.',
      data: { tripId: driverLive.id, reference: driverLive.reference },
    })
  }
}

async function startBareChassisPickup(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: StartPickupInput,
): Promise<StartPickupResult> {
  if (!input.chassisId) {
    throw createError({ statusCode: 422, statusMessage: 'Enter a chassis number.' })
  }

  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const replayed = await loadTripByEvent(tx, auth.companyId, input.eventId)
      if (replayed) return { ...replayed, outcome: 'BARE_CHASSIS' as const, replayed: true }
    }

    await assertNoLiveDriverTrip(tx, auth)
    await assertChassisAvailable(tx, auth.companyId, input.chassisId!, null)

    const [liveForChassis] = await tx
      .select()
      .from(trips)
      .where(and(
        eq(trips.companyId, auth.companyId),
        eq(trips.chassisId, input.chassisId!),
        inArray(trips.status, [...LIVE_TRIP_STATUSES]),
      ))
      .limit(1)

    if (liveForChassis) {
      if (liveForChassis.driverId === auth.driverId && liveForChassis.status === 'PICKUP_IN_PROGRESS') {
        return {
          trip: liveForChassis,
          container: null,
          outcome: 'BARE_CHASSIS',
          replayed: true,
        }
      }
      throw createError({
        statusCode: 409,
        statusMessage: 'That chassis is already on an active movement.',
        data: { tripId: liveForChassis.id, reference: liveForChassis.reference },
      })
    }

    const reference = await nextTripReference(tx, auth.companyId)
    const [trip] = await tx
      .insert(trips)
      .values({
        companyId: auth.companyId,
        reference,
        driverId: auth.driverId,
        containerId: null,
        chassisId: input.chassisId,
        originLocationId: input.originLocationId,
        status: 'PICKUP_IN_PROGRESS',
        kind: 'BARE_CHASSIS',
        isLoaded: false,
      })
      .returning()

    if (!trip) {
      throw createError({ statusCode: 500, statusMessage: 'Could not open the movement.' })
    }

    await recordEvent(tx, {
      id: input.eventId,
      companyId: auth.companyId,
      containerId: null,
      eventType: 'PICKUP_STARTED',
      actorUserId: auth.userId,
      actorDriverId: auth.driverId,
      tripId: trip.id,
      locationId: input.originLocationId,
      chassisId: input.chassisId,
      gps: input.gps,
      payload: { kind: 'BARE_CHASSIS', reference },
    })

    await tx
      .update(chassisTable)
      .set({ status: 'IN_USE', updatedAt: new Date() })
      .where(and(eq(chassisTable.id, input.chassisId!), eq(chassisTable.companyId, auth.companyId)))

    return { trip, container: null, outcome: 'BARE_CHASSIS', replayed: false }
  })
}

export interface ConfirmPickupInput {
  eventId: string
  tripId: string
  chassisId?: string | null
  destinationLocationId?: string | null
  isLoaded: boolean
  sealNumber?: string | null
  notes?: string | null
  gps?: { latitude: number, longitude: number, accuracyMeters?: number } | null
}

function sealForLoadedContainer(isLoaded: boolean, sealNumber?: string | null): string | null {
  if (missingLoadedSeal(isLoaded, sealNumber)) {
    throw createError({ statusCode: 422, statusMessage: LOADED_SEAL_REQUIRED })
  }
  return sealForLoad(isLoaded, sealNumber)
}

/**
 * Confirm a pickup: the container moves into driver custody / in transit and
 * the authoritative pickup and departure events are written. A container
 * pickup is the driver hooking up to a box that is already on its chassis, so
 * no chassis-attach event is written here; that event belongs only to adding
 * a container to a bare chassis the driver is already pulling.
 */
export async function confirmPickup(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: ConfirmPickupInput,
): Promise<{ trip: Trip, container: Container | null, replayed: boolean }> {
  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const replayed = await loadTripByEvent(tx, auth.companyId, input.eventId)
      if (replayed) return { ...replayed, replayed: true }
    }

    const trip = await loadOwnedTrip(tx, auth, input.tripId)

    if (trip.status !== 'PICKUP_IN_PROGRESS') {
      throw createError({ statusCode: 409, statusMessage: 'This pickup has already been confirmed.' })
    }

    if (trip.kind === 'BARE_CHASSIS' || !trip.containerId) {
      return confirmBareChassisPickup(tx, auth, trip, input)
    }

    const [parked] = await tx.select().from(containers).where(eq(containers.id, trip.containerId)).limit(1)
    // A box parked on its chassis travels with it. The container's own link
    // is checked first, then the chassis side of the same pairing.
    let linkedChassisId = parked?.currentChassisId ?? null
    if (!linkedChassisId) {
      const [underBox] = await tx
        .select({ id: chassisTable.id })
        .from(chassisTable)
        .where(and(
          eq(chassisTable.companyId, auth.companyId),
          eq(chassisTable.currentContainerId, trip.containerId),
          isNull(chassisTable.deletedAt),
        ))
        .limit(1)
      linkedChassisId = underBox?.id ?? null
    }
    const chassisId = input.chassisId || trip.chassisId || linkedChassisId || null
    const isLoaded = Boolean(trip.swapPairTripId) || input.isLoaded

    if (chassisId) {
      const mateContainerId = trip.swapPairTripId
        ? (await tx.select({ containerId: trips.containerId }).from(trips).where(eq(trips.id, trip.swapPairTripId)).limit(1))[0]?.containerId
        : null
      await assertChassisAvailable(tx, auth.companyId, chassisId, trip.containerId, mateContainerId)
    }

    const destinationLocationId = await resolvePickupDestination(
      tx,
      auth.companyId,
      trip,
      input.destinationLocationId,
    )

    const now = new Date()
    const sealNumber = sealForLoadedContainer(isLoaded, input.sealNumber)

    await recordEvent(
      tx,
      {
        id: input.eventId,
        companyId: auth.companyId,
        containerId: trip.containerId,
        eventType: 'PICKUP_CONFIRMED',
        occurredAt: now,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId: trip.id,
        locationId: trip.originLocationId,
        chassisId: chassisId ?? null,
        gps: input.gps,
        payload: { isLoaded, sealNumber },
        notes: input.notes ?? null,
      },
      {
        activePoolState: 'DRIVER_CUSTODY',
        currentDriverId: auth.driverId,
        // In transit: the container is with the driver, not at a location.
        currentLocationId: null,
        currentChassisId: chassisId ?? null,
        activeMovementId: trip.id,
        isLoaded,
        sealNumber,
        containerStatus: 'IN_TRANSIT',
      },
    )

    if (chassisId) {
      await tx
        .update(chassisTable)
        .set({ currentContainerId: trip.containerId, currentLocationId: null, status: 'IN_USE', updatedAt: now })
        .where(and(eq(chassisTable.id, chassisId), eq(chassisTable.companyId, auth.companyId)))
    }

    const [updatedTrip] = await tx
      .update(trips)
      .set({
        status: 'IN_TRANSIT',
        chassisId: chassisId ?? null,
        destinationLocationId: destinationLocationId ?? trip.destinationLocationId,
        isLoaded,
        sealNumber,
        pickedUpAt: now,
        driverNotes: input.notes ?? trip.driverNotes,
        updatedAt: now,
        version: sql`${trips.version} + 1`,
      })
      .where(eq(trips.id, trip.id))
      .returning()

    await tx
      .update(drivers)
      .set({ status: 'ON_TRIP', updatedAt: now })
      .where(eq(drivers.id, auth.driverId))

    const [container] = await tx.select().from(containers).where(eq(containers.id, trip.containerId)).limit(1)

    const release = await confirmCsxReleaseForTrip(tx, {
      companyId: auth.companyId,
      tripId: trip.id,
      originLocationId: trip.originLocationId,
      containerNumber: container?.numberNormalized || container?.number,
      containerId: trip.containerId,
    })
    if (release?.pickupNumber) {
      const [withRef] = await tx
        .update(trips)
        .set({
          referenceNumbers: { ...(updatedTrip?.referenceNumbers ?? trip.referenceNumbers), csxPickup: release.pickupNumber },
          updatedAt: now,
        })
        .where(eq(trips.id, trip.id))
        .returning()
      return { trip: withRef ?? updatedTrip!, container: container!, replayed: false }
    }

    return { trip: updatedTrip!, container: container!, replayed: false }
  })
}

async function confirmBareChassisPickup(
  tx: DbExecutor,
  auth: AuthContext & { driverId: string },
  trip: Trip,
  input: ConfirmPickupInput,
): Promise<{ trip: Trip, container: null, replayed: boolean }> {
  const chassisId = input.chassisId ?? trip.chassisId
  if (!chassisId) {
    throw createError({ statusCode: 422, statusMessage: 'Enter a chassis number.' })
  }

  await assertChassisAvailable(tx, auth.companyId, chassisId, null)
  const destinationLocationId = await resolvePickupDestination(
    tx,
    auth.companyId,
    trip,
    input.destinationLocationId,
  )
  const now = new Date()

  await recordEvent(tx, {
    id: input.eventId,
    companyId: auth.companyId,
    containerId: null,
    eventType: 'PICKUP_CONFIRMED',
    occurredAt: now,
    actorUserId: auth.userId,
    actorDriverId: auth.driverId,
    tripId: trip.id,
    locationId: trip.originLocationId,
    chassisId,
    gps: input.gps,
    payload: { kind: 'BARE_CHASSIS' },
    notes: input.notes ?? null,
  })

  await tx
    .update(chassisTable)
    .set({ status: 'IN_USE', currentContainerId: null, updatedAt: now })
    .where(and(eq(chassisTable.id, chassisId), eq(chassisTable.companyId, auth.companyId)))

  const [updatedTrip] = await tx
    .update(trips)
    .set({
      status: 'IN_TRANSIT',
      chassisId,
      destinationLocationId: destinationLocationId ?? trip.destinationLocationId,
      isLoaded: false,
      pickedUpAt: now,
      driverNotes: input.notes ?? trip.driverNotes,
      updatedAt: now,
      version: sql`${trips.version} + 1`,
    })
    .where(eq(trips.id, trip.id))
    .returning()

  await tx
    .update(drivers)
    .set({ status: 'ON_TRIP', updatedAt: now })
    .where(eq(drivers.id, auth.driverId))

  return { trip: updatedTrip!, container: null, replayed: false }
}

export interface CancelPickupInput {
  eventId: string
  tripId: string
  reason?: string | null
}

/**
 * Cancel the driver's live movement. Unconfirmed pickups drop the temporary
 * claim; in-transit / at-stop trips return the box to the origin yard and
 * leave the driver with no active trip. The trip row is deleted — cancelled
 * movements are not kept on Trips.
 */
export async function cancelPickup(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: CancelPickupInput,
): Promise<{ trip: Trip }> {
  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const replayed = await loadTripByEvent(tx, auth.companyId, input.eventId)
      if (replayed?.trip.status === 'CANCELLED') {
        await discardTrip(tx, auth.companyId, replayed.trip.id)
      }
      if (replayed) return { trip: { ...replayed.trip, status: 'CANCELLED' } }
      return { trip: { id: input.tripId, companyId: auth.companyId, status: 'CANCELLED' } as Trip }
    }

    const trip = await loadOwnedTrip(tx, auth, input.tripId)

    if (!(LIVE_TRIP_STATUSES as readonly string[]).includes(trip.status)) {
      throw createError({ statusCode: 409, statusMessage: 'This movement is already finished.' })
    }

    const now = new Date()
    const restoreLocationId = trip.originLocationId

    if (!trip.containerId) {
      await recordEvent(tx, {
        id: input.eventId,
        companyId: auth.companyId,
        containerId: null,
        eventType: 'PICKUP_CANCELLED',
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId: trip.id,
        locationId: restoreLocationId,
        chassisId: trip.chassisId,
        payload: { cancelledFrom: trip.status, kind: trip.kind },
        notes: input.reason ?? 'Driver cancelled the trip.',
      })

      if (trip.chassisId) {
        await tx
          .update(chassisTable)
          .set({
            currentContainerId: null,
            currentLocationId: restoreLocationId,
            status: 'AVAILABLE',
            updatedAt: now,
          })
          .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
      }

      const snapshot: Trip = {
        ...trip,
        status: 'CANCELLED',
        cancelledAt: now,
        driverNotes: input.reason ?? trip.driverNotes,
        updatedAt: now,
      }
      await discardTrip(tx, auth.companyId, trip.id)

      await tx
        .update(drivers)
        .set({ status: 'AVAILABLE', updatedAt: now })
        .where(eq(drivers.id, auth.driverId))

      return { trip: snapshot }
    }

    const previous = await previousPickupState(tx, auth.companyId, trip.id, trip.containerId)
    // The box goes back onto the chassis it was parked on when that is the
    // chassis the trip took; a chassis the driver brought comes off.
    const restoredChassisId = trip.chassisId && previous.chassisId === trip.chassisId ? trip.chassisId : null

    await recordEvent(tx, {
      id: input.eventId,
      companyId: auth.companyId,
      containerId: trip.containerId,
      eventType: 'PICKUP_CANCELLED',
      actorUserId: auth.userId,
      actorDriverId: auth.driverId,
      tripId: trip.id,
      locationId: restoreLocationId,
      payload: {
        restoredState: previous.activePoolState,
        restoredContainerStatus: previous.containerStatus,
        cancelledFrom: trip.status,
      },
      notes: input.reason ?? 'Driver cancelled the trip.',
    }, trip.status === 'PICKUP_IN_PROGRESS'
      ? undefined
      : {
          activePoolState: previous.activePoolState === 'INACTIVE' ? 'AT_LOCATION' : previous.activePoolState,
          currentDriverId: null,
          currentLocationId: restoreLocationId,
          activeMovementId: null,
          currentChassisId: restoredChassisId,
          containerStatus: previous.containerStatus,
        })

    if (trip.status === 'PICKUP_IN_PROGRESS') {
      await releasePickupClaim(tx, auth.companyId, trip.containerId, previous.activePoolState, previous.containerStatus)
    }

    const [pair] = trip.swapPairTripId
      ? await tx.select().from(trips).where(eq(trips.id, trip.swapPairTripId)).limit(1)
      : []
    const pairLive = Boolean(
      pair && (LIVE_TRIP_STATUSES as readonly string[]).includes(pair.status),
    )

    if (trip.chassisId) {
      const giveBackToPair = Boolean(
        pairLive
        && pair?.chassisId === trip.chassisId
        && pair.containerId,
      )
      if (restoredChassisId) {
        await tx
          .update(chassisTable)
          .set({
            currentContainerId: trip.containerId,
            currentLocationId: restoreLocationId,
            status: 'AVAILABLE',
            updatedAt: now,
          })
          .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
      }
      else if (giveBackToPair && pair?.containerId) {
        await tx
          .update(chassisTable)
          .set({
            currentContainerId: pair.containerId,
            status: 'IN_USE',
            updatedAt: now,
          })
          .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
      }
      else {
        await tx
          .update(chassisTable)
          .set({
            currentContainerId: null,
            currentLocationId: restoreLocationId,
            status: 'AVAILABLE',
            updatedAt: now,
          })
          .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
      }
    }

    const snapshot: Trip = {
      ...trip,
      status: 'CANCELLED',
      cancelledAt: now,
      driverNotes: input.reason ?? trip.driverNotes,
      swapPairTripId: null,
      updatedAt: now,
    }
    await reopenCsxReleaseForTrip(tx, auth.companyId, trip.id)
    await discardTrip(tx, auth.companyId, trip.id)

    const [otherLive] = await tx
      .select({ id: trips.id })
      .from(trips)
      .where(and(
        eq(trips.companyId, auth.companyId),
        eq(trips.driverId, auth.driverId),
        inArray(trips.status, [...LIVE_TRIP_STATUSES]),
      ))
      .limit(1)

    if (!otherLive) {
      await tx
        .update(drivers)
        .set({ status: 'AVAILABLE', updatedAt: now })
        .where(eq(drivers.id, auth.driverId))
    }

    return { trip: snapshot }
  })
}

/**
 * Take a container off a live driver claim so it can be scanned into a yard
 * or started on a new pickup. Cancels the open trip when one exists.
 */
export async function releaseContainerFromDriver(
  db: Database,
  auth: AuthContext,
  containerId: string,
): Promise<{ ok: true, containerId: string }> {
  const [container] = await db
    .select()
    .from(containers)
    .where(and(eq(containers.id, containerId), eq(containers.companyId, auth.companyId)))
    .limit(1)

  if (!container) {
    throw createError({ statusCode: 404, statusMessage: 'Container not found.' })
  }

  const [live] = await db
    .select()
    .from(trips)
    .where(and(
      eq(trips.companyId, auth.companyId),
      inArray(trips.status, [...LIVE_TRIP_STATUSES]),
      or(
        eq(trips.containerId, containerId),
        container.activeMovementId ? eq(trips.id, container.activeMovementId) : sql`false`,
      ),
    ))
    .limit(1)

  if (live?.driverId) {
    await cancelPickup(db, {
      ...auth,
      driverId: live.driverId,
    }, {
      eventId: crypto.randomUUID(),
      tripId: live.id,
      reason: 'Released so the container could be added on site.',
    })
  }

  const [fresh] = await db
    .select()
    .from(containers)
    .where(and(eq(containers.id, containerId), eq(containers.companyId, auth.companyId)))
    .limit(1)
  const parked = Boolean(fresh?.currentLocationId ?? container.currentLocationId)
  const now = new Date()
  await db
    .update(containers)
    .set({
      currentDriverId: null,
      activeMovementId: null,
      activePoolState: parked ? 'AT_LOCATION' : 'EXCEPTION',
      lastActivityAt: now,
      updatedAt: now,
      version: sql`${containers.version} + 1`,
    })
    .where(and(eq(containers.id, containerId), eq(containers.companyId, auth.companyId)))

  return { ok: true, containerId }
}

async function continueChassisOnlyTrip(
  tx: DbExecutor,
  auth: AuthContext & { driverId: string },
  input: { chassisId: string, originLocationId: string, now: Date },
): Promise<Trip> {
  const reference = await nextTripReference(tx, auth.companyId)
  const [trip] = await tx
    .insert(trips)
    .values({
      companyId: auth.companyId,
      reference,
      driverId: auth.driverId,
      containerId: null,
      chassisId: input.chassisId,
      originLocationId: input.originLocationId,
      destinationLocationId: null,
      status: 'IN_TRANSIT',
      kind: 'BARE_CHASSIS',
      isLoaded: false,
      pickedUpAt: input.now,
    })
    .returning()

  if (!trip) {
    throw createError({ statusCode: 500, statusMessage: 'Could not open the chassis movement.' })
  }

  await recordEvent(tx, {
    id: crypto.randomUUID(),
    companyId: auth.companyId,
    containerId: null,
    eventType: 'PICKUP_CONFIRMED',
    occurredAt: input.now,
    actorUserId: auth.userId,
    actorDriverId: auth.driverId,
    tripId: trip.id,
    locationId: input.originLocationId,
    chassisId: input.chassisId,
    payload: { kind: 'BARE_CHASSIS', continuedFromDropoff: true },
  })

  await tx
    .update(chassisTable)
    .set({
      currentContainerId: null,
      currentLocationId: null,
      status: 'IN_USE',
      updatedAt: input.now,
    })
    .where(and(eq(chassisTable.id, input.chassisId), eq(chassisTable.companyId, auth.companyId)))

  return trip
}

export interface CompleteDropoffInput {
  eventId: string
  tripId: string
  destinationLocationId: string
  /** Geographic pin on the location's OpenStreetMap fence. */
  retainChassis: boolean
  /**
   * Ignored by the server. A service life completes only when the drop-off
   * location is a marine terminal or rail yard.
   */
  isFinalRelease?: boolean
  notes?: string | null
  gps?: { latitude: number, longitude: number, accuracyMeters?: number } | null
  /**
   * An in-between stop: the driver stops here but keeps everything on the
   * truck. Ends this leg and opens the next one with the same container and
   * chassis. Nothing is dropped or released and no duty cycle closes.
   */
  intermediateStop?: boolean
}

/**
 * Complete a drop-off. The existing container is moved between active states
 * and locations — a second container record is never created (spec 5.3).
 */
export async function completeDropoff(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: CompleteDropoffInput,
): Promise<{ trip: Trip, container: Container | null, replayed: boolean, swapCompleted?: boolean, followOnTrip?: Trip | null }> {
  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const replayed = await loadTripByEvent(tx, auth.companyId, input.eventId)
      if (replayed) return { ...replayed, replayed: true }
    }

    const trip = await loadOwnedTrip(tx, auth, input.tripId)

    if (!(['IN_TRANSIT', 'DROPOFF_IN_PROGRESS'] as string[]).includes(trip.status)) {
      throw createError({ statusCode: 409, statusMessage: 'This movement is not in transit.' })
    }

    if (input.intermediateStop) {
      return completeIntermediateStop(tx, auth, trip, input)
    }

    if (!trip.containerId) {
      return completeBareChassisDropoff(tx, auth, trip, input)
    }

    const now = new Date()
    const detachChassis = Boolean(trip.chassisId) && !input.retainChassis
    const destination = await loadLocation(tx, auth.companyId, input.destinationLocationId)
    const isFinalRelease = dropoffCompletesServiceLife(destination.type)
    const containerStatus = containerStatusAfterDropoff(destination.type)
    let followOnTrip: Trip | null = null
    let keepChassisId: string | null = null

    await recordEvent(
      tx,
      {
        id: input.eventId,
        companyId: auth.companyId,
        containerId: trip.containerId,
        eventType: 'DROPOFF_CONFIRMED',
        occurredAt: now,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId: trip.id,
        locationId: input.destinationLocationId,
        chassisId: input.retainChassis ? trip.chassisId : null,
        gps: input.gps,
        payload: {
          isFinalRelease,
          retainChassis: input.retainChassis,
          keepChassisWithDriver: detachChassis,
          locationType: destination.type,
          containerStatus,
        },
        notes: input.notes ?? null,
      },
      {
        activePoolState: isFinalRelease ? 'INACTIVE' : 'AT_LOCATION',
        currentDriverId: null,
        currentLocationId: input.destinationLocationId,
        activeMovementId: null,
        currentChassisId: input.retainChassis ? trip.chassisId : null,
        releasedAt: isFinalRelease ? now : null,
        containerStatus,
      },
    )

    if (detachChassis && trip.chassisId) {
      const [chassisRow] = await tx
        .select({ currentContainerId: chassisTable.currentContainerId })
        .from(chassisTable)
        .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
        .limit(1)
      if (chassisRow?.currentContainerId && chassisRow.currentContainerId !== trip.containerId) {
        // Chassis already moved onto the swap load — leave it in use.
      }
      else {
        await recordChassisHang(tx, auth, {
          containerId: trip.containerId,
          chassisId: trip.chassisId,
          tripId: trip.id,
          locationId: input.destinationLocationId,
          kind: 'DETACH',
          now,
        })
        await tx
          .update(chassisTable)
          .set({
            currentContainerId: null,
            currentLocationId: null,
            status: 'IN_USE',
            updatedAt: now,
          })
          .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
        keepChassisId = trip.chassisId
      }
    }

    if (input.retainChassis && trip.chassisId) {
      // Box and chassis stay together, so the chassis is now where the box is.
      await tx
        .update(chassisTable)
        .set({
          currentContainerId: trip.containerId,
          currentLocationId: input.destinationLocationId,
          status: 'IN_USE',
          updatedAt: now,
        })
        .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
    }

    if (isFinalRelease) {
      await recordEvent(tx, {
        id: crypto.randomUUID(),
        companyId: auth.companyId,
        containerId: trip.containerId,
        eventType: 'RELEASED',
        occurredAt: now,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId: trip.id,
        locationId: input.destinationLocationId,
        notes: 'Final release from the tracked network.',
      })
    }

    const [updatedTrip] = await tx
      .update(trips)
      .set({
        status: 'COMPLETED',
        destinationLocationId: input.destinationLocationId,
        chassisId: input.retainChassis ? trip.chassisId : null,
        isFinalRelease,
        droppedOffAt: now,
        completedAt: now,
        driverNotes: input.notes ?? trip.driverNotes,
        updatedAt: now,
        version: sql`${trips.version} + 1`,
      })
      .where(eq(trips.id, trip.id))
      .returning()

    if (keepChassisId) {
      followOnTrip = await continueChassisOnlyTrip(tx, auth, {
        chassisId: keepChassisId,
        originLocationId: input.destinationLocationId,
        now,
      })
    }

    const [otherLive] = followOnTrip
      ? [{ id: followOnTrip.id }]
      : await tx
          .select({ id: trips.id })
          .from(trips)
          .where(and(
            eq(trips.companyId, auth.companyId),
            eq(trips.driverId, auth.driverId),
            inArray(trips.status, [...LIVE_TRIP_STATUSES]),
            ne(trips.id, trip.id),
          ))
          .limit(1)

    if (followOnTrip) {
      await tx
        .update(drivers)
        .set({ status: 'ON_TRIP', updatedAt: now })
        .where(eq(drivers.id, auth.driverId))
    }
    else if (!otherLive) {
      await tx
        .update(drivers)
        .set({ status: 'AVAILABLE', updatedAt: now })
        .where(eq(drivers.id, auth.driverId))
    }

    const [container] = await tx.select().from(containers).where(eq(containers.id, trip.containerId)).limit(1)

    return {
      trip: updatedTrip!,
      container: container!,
      replayed: false,
      swapCompleted: Boolean(trip.swapPairTripId && otherLive && otherLive.id !== followOnTrip?.id),
      followOnTrip,
    }
  })
}

/**
 * Stop and keep going. The leg ends at the stop on paper (so trips and time
 * cards show the stop), and the next leg opens at once from the same place
 * with the same container and chassis. Only ARRIVED and DEPARTED are
 * recorded, which never open or close a duty cycle, so the equipment's
 * history runs straight through the stop.
 */
async function completeIntermediateStop(
  tx: DbExecutor,
  auth: AuthContext & { driverId: string },
  trip: Trip,
  input: CompleteDropoffInput,
): Promise<{ trip: Trip, container: Container | null, replayed: boolean, followOnTrip: Trip }> {
  const now = new Date()
  const stopId = input.destinationLocationId
  await loadLocation(tx, auth.companyId, stopId)

  await recordEvent(tx, {
    id: input.eventId,
    companyId: auth.companyId,
    containerId: trip.containerId,
    eventType: 'ARRIVED',
    occurredAt: now,
    actorUserId: auth.userId,
    actorDriverId: auth.driverId,
    tripId: trip.id,
    locationId: stopId,
    chassisId: trip.chassisId,
    gps: input.gps,
    payload: { intermediateStop: true },
    notes: input.notes ?? null,
  })

  // The old leg must stop being live before the next one claims the box.
  const [updatedTrip] = await tx
    .update(trips)
    .set({
      status: 'COMPLETED',
      destinationLocationId: stopId,
      arrivedAt: trip.arrivedAt ?? now,
      droppedOffAt: now,
      completedAt: now,
      driverNotes: input.notes ?? trip.driverNotes,
      updatedAt: now,
      version: sql`${trips.version} + 1`,
    })
    .where(eq(trips.id, trip.id))
    .returning()

  const reference = await nextTripReference(tx, auth.companyId)
  const [nextLeg] = await tx
    .insert(trips)
    .values({
      companyId: auth.companyId,
      reference,
      driverId: auth.driverId,
      truckId: trip.truckId,
      containerId: trip.containerId,
      chassisId: trip.chassisId,
      kind: trip.kind,
      originLocationId: stopId,
      destinationLocationId: null,
      status: 'IN_TRANSIT',
      isLoaded: trip.isLoaded,
      sealNumber: trip.sealNumber,
      customer: trip.customer,
      steamshipLine: trip.steamshipLine,
      referenceNumbers: trip.referenceNumbers,
      dutyCycleId: trip.dutyCycleId,
      pickedUpAt: now,
    })
    .returning()
  if (!nextLeg) {
    throw createError({ statusCode: 500, statusMessage: 'Could not start the next leg.' })
  }

  await recordEvent(
    tx,
    {
      id: crypto.randomUUID(),
      companyId: auth.companyId,
      containerId: trip.containerId,
      eventType: 'DEPARTED',
      occurredAt: now,
      actorUserId: auth.userId,
      actorDriverId: auth.driverId,
      tripId: nextLeg.id,
      locationId: stopId,
      chassisId: trip.chassisId,
      payload: { intermediateStop: true, previousTripId: trip.id },
    },
    trip.containerId
      ? {
          currentDriverId: auth.driverId,
          currentLocationId: null,
          activeMovementId: nextLeg.id,
          currentChassisId: trip.chassisId,
        }
      : undefined,
  )

  await tx
    .update(drivers)
    .set({ status: 'ON_TRIP', updatedAt: now })
    .where(eq(drivers.id, auth.driverId))

  const container = trip.containerId
    ? (await tx.select().from(containers).where(eq(containers.id, trip.containerId)).limit(1))[0] ?? null
    : null

  return { trip: updatedTrip!, container, replayed: false, followOnTrip: nextLeg }
}

async function completeBareChassisDropoff(
  tx: DbExecutor,
  auth: AuthContext & { driverId: string },
  trip: Trip,
  input: CompleteDropoffInput,
): Promise<{ trip: Trip, container: null, replayed: boolean, followOnTrip?: Trip | null }> {
  const now = new Date()
  const detachChassis = Boolean(trip.chassisId) && !input.retainChassis
  const destination = await loadLocation(tx, auth.companyId, input.destinationLocationId)
  const isFinalRelease = dropoffCompletesServiceLife(destination.type)
  let followOnTrip: Trip | null = null

  await recordEvent(tx, {
    id: input.eventId,
    companyId: auth.companyId,
    containerId: null,
    eventType: 'DROPOFF_CONFIRMED',
    occurredAt: now,
    actorUserId: auth.userId,
    actorDriverId: auth.driverId,
    tripId: trip.id,
    locationId: input.destinationLocationId,
    chassisId: trip.chassisId,
    gps: input.gps,
    payload: {
      kind: trip.kind === 'BOBTAIL' ? 'BOBTAIL' : 'BARE_CHASSIS',
      retainChassis: input.retainChassis,
      locationType: destination.type,
      isFinalRelease,
    },
    notes: input.notes ?? null,
  })

  if (detachChassis && trip.chassisId) {
    await tx
      .update(chassisTable)
      .set({
        currentContainerId: null,
        currentLocationId: input.destinationLocationId,
        status: 'AVAILABLE',
        updatedAt: now,
      })
      .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
  }

  const [updatedTrip] = await tx
    .update(trips)
    .set({
      status: 'COMPLETED',
      destinationLocationId: input.destinationLocationId,
      // Keep the chassis on the completed row so history cards can show its number.
      chassisId: trip.chassisId,
      isFinalRelease,
      droppedOffAt: now,
      completedAt: now,
      driverNotes: input.notes ?? trip.driverNotes,
      updatedAt: now,
      version: sql`${trips.version} + 1`,
    })
    .where(eq(trips.id, trip.id))
    .returning()

  // "Keep with you": this chassis-only trip ends here on paper, but the
  // driver is still holding the same chassis, so a fresh trip opens right
  // away — same shape as dropping a container but keeping its chassis.
  // Without this, the driver was left with no live trip at all and no way
  // to attach a container from Home until dispatch intervened.
  if (input.retainChassis && trip.chassisId) {
    followOnTrip = await continueChassisOnlyTrip(tx, auth, {
      chassisId: trip.chassisId,
      originLocationId: input.destinationLocationId,
      now,
    })
  }

  await tx
    .update(drivers)
    .set({ status: followOnTrip ? 'ON_TRIP' : 'AVAILABLE', updatedAt: now })
    .where(eq(drivers.id, auth.driverId))

  return { trip: updatedTrip!, container: null, replayed: false, followOnTrip }
}

export interface CorrectTripSealInput {
  eventId: string
  tripId: string
  sealNumber: string
}

/** Fix the seal on a live loaded trip. Updates the trip and the container. */
export async function correctTripSeal(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: CorrectTripSealInput,
): Promise<{ trip: Trip, container: Container | null, replayed: boolean }> {
  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const replayed = await loadTripByEvent(tx, auth.companyId, input.eventId)
      if (replayed) return { ...replayed, replayed: true }
    }

    const trip = await loadOwnedTrip(tx, auth, input.tripId)
    if (!(['IN_TRANSIT', 'DROPOFF_IN_PROGRESS', 'COMPLETED'] as string[]).includes(trip.status)) {
      throw createError({ statusCode: 409, statusMessage: 'Seal can only be edited once the container is loaded.' })
    }
    if (trip.kind === 'BARE_CHASSIS' || !trip.containerId) {
      throw createError({ statusCode: 422, statusMessage: 'Seal is only for a loaded container.' })
    }
    if (!trip.isLoaded) {
      throw createError({ statusCode: 422, statusMessage: 'Seal can be edited on a loaded container.' })
    }

    const sealNumber = sealForLoadedContainer(true, input.sealNumber)
    const now = new Date()

    await recordEvent(
      tx,
      {
        id: input.eventId,
        companyId: auth.companyId,
        containerId: trip.containerId,
        eventType: 'CORRECTION',
        occurredAt: now,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId: trip.id,
        locationId: trip.destinationLocationId ?? trip.originLocationId,
        chassisId: trip.chassisId,
        payload: { sealNumber, previousSealNumber: trip.sealNumber },
        notes: 'Seal corrected from the trip card.',
      },
      {
        isLoaded: true,
        sealNumber,
      },
    )

    const [updatedTrip] = await tx
      .update(trips)
      .set({
        sealNumber,
        updatedAt: now,
        version: sql`${trips.version} + 1`,
      })
      .where(eq(trips.id, trip.id))
      .returning()

    const [container] = await tx.select().from(containers).where(eq(containers.id, trip.containerId)).limit(1)
    return { trip: updatedTrip!, container: container ?? null, replayed: false }
  })
}

export interface CorrectTripDetailsInput {
  tripId: string
  notes?: string | null
  originLocationId?: string | null
  destinationLocationId?: string | null
  customer?: string | null
  /**
   * Adjust an already-recorded pickup or drop-off instant — e.g. the driver
   * fixed the clock time on their time card and that should flow back to
   * the trip it came from. Never used to set one that hasn't happened yet;
   * that still only ever happens through the live pickup/drop-off flow.
   */
  pickedUpAt?: Date
  droppedOffAt?: Date
  /**
   * Clear the swap pairing on this trip and its mate. For when "Swap" got
   * tapped as a shortcut to start the next pickup rather than because this
   * was actually a same-visit hookup, and history should not keep calling
   * it one.
   */
  unswap?: boolean
}

/**
 * Fix up a trip's own record after the fact — the notes, which locations it
 * ran between, its pickup/drop-off times, or whether it should still be
 * paired as a swap. Unlike the live-only edits above (the seal, the
 * intended drop-off), this works on a trip of any status except a
 * cancelled one, so an old, finished trip — or one just reconstructed to
 * fill a missing-trip gap — is never stuck showing the wrong thing with no
 * way to fix it. It never touches equipment, pool state, driver status, or
 * the container's own event history, so it can't corrupt anything live —
 * a time or place correction here is the trip's own record catching up to
 * what the driver says actually happened, not a replay of events.
 */
export async function correctTripDetails(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: CorrectTripDetailsInput,
): Promise<{ trip: Trip }> {
  return db.transaction(async (tx) => {
    const trip = await loadOwnedTrip(tx, auth, input.tripId)
    if (trip.status === 'CANCELLED') {
      throw createError({ statusCode: 409, statusMessage: 'A cancelled trip cannot be edited.' })
    }

    const set: Partial<typeof trips.$inferInsert> = { updatedAt: new Date(), version: sql`${trips.version} + 1` }
    if (input.notes !== undefined) set.driverNotes = input.notes
    if (input.customer !== undefined) set.customer = input.customer?.trim() || null
    if (input.originLocationId !== undefined) {
      if (input.originLocationId) await loadLocation(tx, auth.companyId, input.originLocationId)
      set.originLocationId = input.originLocationId
    }
    if (input.destinationLocationId !== undefined) {
      if (input.destinationLocationId) await loadLocation(tx, auth.companyId, input.destinationLocationId)
      set.destinationLocationId = input.destinationLocationId
    }
    if (input.pickedUpAt !== undefined) {
      if (!trip.pickedUpAt) {
        throw createError({ statusCode: 409, statusMessage: 'This trip has not been picked up yet.' })
      }
      const droppedOffAt = input.droppedOffAt ?? trip.droppedOffAt
      if (droppedOffAt && input.pickedUpAt > droppedOffAt) {
        throw createError({ statusCode: 422, statusMessage: 'Pickup cannot be after drop-off.' })
      }
      set.pickedUpAt = input.pickedUpAt
    }
    if (input.droppedOffAt !== undefined) {
      if (!trip.droppedOffAt) {
        throw createError({ statusCode: 409, statusMessage: 'This trip has not been dropped off yet.' })
      }
      const pickedUpAt = input.pickedUpAt ?? trip.pickedUpAt
      if (pickedUpAt && input.droppedOffAt < pickedUpAt) {
        throw createError({ statusCode: 422, statusMessage: 'Drop-off cannot be before pickup.' })
      }
      set.droppedOffAt = input.droppedOffAt
      if (trip.completedAt) set.completedAt = input.droppedOffAt
    }
    if (input.unswap && trip.swapPairTripId) {
      set.swapPairTripId = null
      await tx
        .update(trips)
        .set({ swapPairTripId: null, updatedAt: new Date() })
        .where(and(eq(trips.id, trip.swapPairTripId), eq(trips.companyId, auth.companyId)))
    }

    const [updatedTrip] = await tx
      .update(trips)
      .set(set)
      .where(eq(trips.id, trip.id))
      .returning()

    return { trip: updatedTrip! }
  })
}

export interface RecordManualTripInput {
  /** BOBTAIL is the tractor alone: no container, no chassis. */
  kind: TripKind | 'BOBTAIL'
  containerNumber?: string | null
  containerType?: Container['containerType'] | null
  equipmentType?: Container['equipmentType'] | null
  chassisNumber?: string | null
  isLoaded: boolean
  sealNumber?: string | null
  originLocationId: string
  destinationLocationId: string
  customer?: string | null
  pickedUpAt: Date
  droppedOffAt: Date
  notes?: string | null
  /** A detected gap this trip fills — cleared once the real trip exists. */
  resolvesGap?: { priorTripId: string, nextTripId: string } | null
}

/**
 * A trip the driver is logging after the fact — forgot to run it through the
 * app live, or it happened before they started using it at all — with the
 * real equipment, stops and times entered up front rather than a blank
 * placeholder nobody can finish filling in (the old "missing trip" gap
 * filler inserted an empty bare-chassis row that could never be fixed up:
 * `correctTripDetails` has no way to attach a container or chassis to a
 * trip that isn't live, and `attachContainerToTrip` refuses anything that
 * isn't already IN_TRANSIT). This writes the trip straight to its finished
 * state — the same pool/chassis end-state a live pickup-then-drop-off would
 * leave behind — so the equipment's own record and the driver's time card
 * both read exactly as if the trip had run through the app normally.
 */
export async function recordManualTrip(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: RecordManualTripInput,
): Promise<{ trip: Trip, container: Container | null }> {
  assertManualTimes(input)
  return db.transaction(tx => writeManualTrip(tx, auth, input))
}

/**
 * A customer swap logged after the fact: the empty brought in and the load
 * taken out at the same stop, written as the two finished trips a live swap
 * leaves behind and paired the same way the Swap button pairs them.
 */
export async function recordManualSwap(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: { empty: RecordManualTripInput, load: RecordManualTripInput },
): Promise<{ empty: Trip, load: Trip }> {
  const { empty, load } = input
  if (empty.kind !== 'CONTAINER' || load.kind !== 'CONTAINER') {
    throw createError({ statusCode: 422, statusMessage: 'A swap is an empty container in and a load out.' })
  }
  if (empty.destinationLocationId !== load.originLocationId) {
    throw createError({ statusCode: 422, statusMessage: 'The empty and the load must meet at the same stop.' })
  }
  if (normalizeContainerNumber(empty.containerNumber ?? '') === normalizeContainerNumber(load.containerNumber ?? '')) {
    throw createError({ statusCode: 422, statusMessage: 'The empty and the load must be different containers.' })
  }
  if (load.pickedUpAt.getTime() < empty.droppedOffAt.getTime()) {
    throw createError({ statusCode: 422, statusMessage: 'The load is picked up after the empty is dropped.' })
  }
  assertManualTimes(empty)
  assertManualTimes(load)

  return db.transaction(async (tx) => {
    const emptyTrip = (await writeManualTrip(tx, auth, { ...empty, isLoaded: false })).trip
    const loadTrip = (await writeManualTrip(tx, auth, { ...load, isLoaded: true })).trip
    const now = new Date()
    await tx.update(trips).set({ swapPairTripId: loadTrip.id, updatedAt: now }).where(eq(trips.id, emptyTrip.id))
    await tx.update(trips).set({ swapPairTripId: emptyTrip.id, updatedAt: now }).where(eq(trips.id, loadTrip.id))
    return {
      empty: { ...emptyTrip, swapPairTripId: loadTrip.id },
      load: { ...loadTrip, swapPairTripId: emptyTrip.id },
    }
  })
}

function assertManualTimes(input: RecordManualTripInput) {
  if (input.droppedOffAt.getTime() < input.pickedUpAt.getTime()) {
    throw createError({ statusCode: 422, statusMessage: 'Drop-off cannot be before pickup.' })
  }
  if (input.pickedUpAt.getTime() > Date.now() + 5 * 60 * 1000) {
    throw createError({ statusCode: 422, statusMessage: 'A trip cannot be recorded in the future.' })
  }
}

async function writeManualTrip(
  tx: DbExecutor,
  auth: AuthContext & { driverId: string },
  input: RecordManualTripInput,
): Promise<{ trip: Trip, container: Container | null }> {
  await loadLocation(tx, auth.companyId, input.originLocationId)
  const destination = await loadLocation(tx, auth.companyId, input.destinationLocationId)
  const isFinalRelease = dropoffCompletesServiceLife(destination.type)
  const containerStatus = containerStatusAfterDropoff(destination.type)
  const isLoaded = input.kind === 'CONTAINER' ? input.isLoaded : false
  const sealNumber = input.kind === 'CONTAINER' ? sealForLoadedContainer(isLoaded, input.sealNumber) : null

  let chassisId: string | null = null
  if (input.kind !== 'BOBTAIL' && input.chassisNumber?.trim()) {
    const normalized = input.chassisNumber.trim().toUpperCase()
    const [chassisRow] = await tx
      .select()
      .from(chassisTable)
      .where(and(eq(chassisTable.companyId, auth.companyId), eq(chassisTable.number, normalized)))
      .limit(1)
    if (!chassisRow) {
      throw createError({ statusCode: 404, statusMessage: `Chassis ${normalized} was not found.` })
    }
    chassisId = chassisRow.id
  } else if (input.kind === 'BARE_CHASSIS') {
    throw createError({ statusCode: 422, statusMessage: 'Enter a chassis number.' })
  }

  let container: Container | null = null
  let claimedContainerId: string | null = null

  if (input.kind === 'CONTAINER') {
    if (!input.containerNumber || !input.containerType) {
      throw createError({ statusCode: 422, statusMessage: 'Enter a container number.' })
    }
    const claim = await claimContainerForPickup(tx, {
      companyId: auth.companyId,
      driverId: auth.driverId,
      userId: auth.userId,
      rawNumber: input.containerNumber,
      containerType: input.containerType,
      equipmentType: input.equipmentType ?? undefined,
    })
    claimedContainerId = claim.container.id
  }

  // The trip row is inserted with a known id before any event references
  // it — every other mover here operates on a trip that already exists,
  // and the duty-cycle filing below keys events to a real tripId the same
  // way, rather than inventing a chicken-and-egg special case.
  const tripId = crypto.randomUUID()
  const reference = await nextTripReference(tx, auth.companyId)
  const [trip] = await tx
    .insert(trips)
    .values({
      id: tripId,
      companyId: auth.companyId,
      reference,
      driverId: auth.driverId,
      containerId: claimedContainerId,
      chassisId,
      originLocationId: input.originLocationId,
      destinationLocationId: input.destinationLocationId,
      kind: input.kind,
      status: 'COMPLETED',
      isLoaded,
      sealNumber,
      customer: input.customer?.trim() || null,
      isFinalRelease,
      pickedUpAt: input.pickedUpAt,
      droppedOffAt: input.droppedOffAt,
      completedAt: input.droppedOffAt,
      driverNotes: input.notes?.trim() || null,
    })
    .returning()

  if (!trip) {
    throw createError({ statusCode: 500, statusMessage: 'Could not record the trip.' })
  }

  if (claimedContainerId) {
    // Opens the duty cycle at pickup, same as a live PICKUP_CONFIRMED.
    await recordEvent(
      tx,
      {
        id: crypto.randomUUID(),
        companyId: auth.companyId,
        containerId: claimedContainerId,
        eventType: 'PICKUP_CONFIRMED',
        occurredAt: input.pickedUpAt,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId,
        locationId: input.originLocationId,
        chassisId,
        payload: { isLoaded, sealNumber, manualTrip: true },
        notes: 'Recorded manually by the driver.',
      },
      {
        activePoolState: 'DRIVER_CUSTODY',
        currentDriverId: auth.driverId,
        currentLocationId: null,
        currentChassisId: chassisId,
        activeMovementId: tripId,
        isLoaded,
        sealNumber,
        containerStatus: 'IN_TRANSIT',
      },
    )

    // Then closes it at drop-off, same as a live DROPOFF_CONFIRMED — this
    // is the patch that sticks, since it runs after the one above.
    await recordEvent(
      tx,
      {
        id: crypto.randomUUID(),
        companyId: auth.companyId,
        containerId: claimedContainerId,
        eventType: 'DROPOFF_CONFIRMED',
        occurredAt: input.droppedOffAt,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId,
        locationId: input.destinationLocationId,
        chassisId,
        payload: { isFinalRelease, containerStatus, manualTrip: true },
        notes: 'Recorded manually by the driver.',
      },
      {
        activePoolState: isFinalRelease ? 'INACTIVE' : 'AT_LOCATION',
        currentDriverId: null,
        currentLocationId: input.destinationLocationId,
        activeMovementId: null,
        currentChassisId: chassisId,
        releasedAt: isFinalRelease ? input.droppedOffAt : null,
        containerStatus,
      },
    )

    if (chassisId) {
      await tx
        .update(chassisTable)
        .set({ currentContainerId: claimedContainerId, status: 'IN_USE', updatedAt: new Date() })
        .where(and(eq(chassisTable.id, chassisId), eq(chassisTable.companyId, auth.companyId)))
    }

    if (isFinalRelease) {
      await recordEvent(tx, {
        id: crypto.randomUUID(),
        companyId: auth.companyId,
        containerId: claimedContainerId,
        eventType: 'RELEASED',
        occurredAt: input.droppedOffAt,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId,
        locationId: input.destinationLocationId,
        notes: 'Final release from the tracked network.',
      })
    }

    const [fresh] = await tx.select().from(containers).where(eq(containers.id, claimedContainerId)).limit(1)
    container = fresh ?? null
  }
  else if (chassisId) {
    await tx
      .update(chassisTable)
      .set({
        currentContainerId: null,
        currentLocationId: input.destinationLocationId,
        status: 'AVAILABLE',
        updatedAt: new Date(),
      })
      .where(and(eq(chassisTable.id, chassisId), eq(chassisTable.companyId, auth.companyId)))
  }

  if (input.resolvesGap) {
    await tx.delete(tripGaps).where(and(
      eq(tripGaps.companyId, auth.companyId),
      eq(tripGaps.priorTripId, input.resolvesGap.priorTripId),
      eq(tripGaps.nextTripId, input.resolvesGap.nextTripId),
    ))
  }

  return { trip, container }
}

export interface AttachContainerInput {
  eventId: string
  tripId: string
  containerNumber: string
  containerType: Container['containerType']
  equipmentType?: Container['equipmentType']
  isLoaded?: boolean
  sealNumber?: string | null
}

/**
 * Hang a container on an in-progress bare-chassis movement.
 */
export async function attachContainerToTrip(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: AttachContainerInput,
): Promise<StartPickupResult> {
  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const replayed = await loadTripByEvent(tx, auth.companyId, input.eventId)
      if (replayed) return { ...replayed, outcome: 'REUSE_ACTIVE' as const, replayed: true }
    }

    const trip = await loadOwnedTrip(tx, auth, input.tripId)
    if (!(['IN_TRANSIT', 'DROPOFF_IN_PROGRESS'] as string[]).includes(trip.status)) {
      throw createError({ statusCode: 409, statusMessage: 'Confirm the chassis pickup before adding a container.' })
    }
    if (trip.containerId) {
      throw createError({ statusCode: 409, statusMessage: 'This movement already has a container.' })
    }
    if (!trip.chassisId) {
      throw createError({ statusCode: 422, statusMessage: 'This movement has no chassis to load onto.' })
    }

    const claim = await claimContainerForPickup(tx, {
      companyId: auth.companyId,
      driverId: auth.driverId,
      userId: auth.userId,
      rawNumber: input.containerNumber,
      containerType: input.containerType,
      equipmentType: input.equipmentType,
    })

    const now = new Date()
    const isLoaded = input.isLoaded ?? false
    const sealNumber = sealForLoadedContainer(isLoaded, input.sealNumber)

    await recordEvent(
      tx,
      {
        id: input.eventId,
        companyId: auth.companyId,
        containerId: claim.container.id,
        eventType: 'PICKUP_CONFIRMED',
        occurredAt: now,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        tripId: trip.id,
        chassisId: trip.chassisId,
        payload: {
          previousState: claim.container.activePoolState,
          previousContainerStatus: claim.container.containerStatus,
          attachedToBareChassis: true,
        },
      },
      {
        activePoolState: 'DRIVER_CUSTODY',
        currentDriverId: auth.driverId,
        currentLocationId: null,
        currentChassisId: trip.chassisId,
        activeMovementId: trip.id,
        isLoaded,
        sealNumber,
        containerStatus: 'IN_TRANSIT',
      },
    )

    await tx
      .update(chassisTable)
      .set({ currentContainerId: claim.container.id, status: 'IN_USE', updatedAt: now })
      .where(and(eq(chassisTable.id, trip.chassisId), eq(chassisTable.companyId, auth.companyId)))
    await recordChassisHang(tx, auth, {
      containerId: claim.container.id,
      chassisId: trip.chassisId,
      tripId: trip.id,
      locationId: trip.originLocationId,
      kind: 'ATTACH',
      now,
    })

    const [updatedTrip] = await tx
      .update(trips)
      .set({
        containerId: claim.container.id,
        kind: 'CONTAINER',
        isLoaded,
        sealNumber,
        updatedAt: now,
        version: sql`${trips.version} + 1`,
      })
      .where(eq(trips.id, trip.id))
      .returning()

    const [container] = await tx.select().from(containers).where(eq(containers.id, claim.container.id)).limit(1)
    return {
      trip: updatedTrip!,
      container: container!,
      outcome: claim.outcome,
      replayed: false,
    }
  })
}

/** Live movements the driver currently owns, oldest first (empty inbound before a swap load). */
export async function findActiveTrips(db: Database, companyId: string, driverId: string): Promise<Trip[]> {
  return db
    .select()
    .from(trips)
    .where(and(
      eq(trips.companyId, companyId),
      eq(trips.driverId, driverId),
      inArray(trips.status, [...LIVE_TRIP_STATUSES]),
    ))
    .orderBy(trips.createdAt)
}

/** The driver's current live movement, if any. */
export async function findActiveTrip(db: Database, companyId: string, driverId: string): Promise<Trip | null> {
  const [trip] = await findActiveTrips(db, companyId, driverId)
  return trip ?? null
}

/* ------------------------------------------------------------------ */

async function loadSwapSourceTrip(
  tx: DbExecutor,
  auth: AuthContext & { driverId: string },
  tripId: string,
  originLocationId: string,
): Promise<Trip> {
  const [source] = await tx
    .select()
    .from(trips)
    .where(and(eq(trips.id, tripId), eq(trips.companyId, auth.companyId)))
    .limit(1)

  if (!source) {
    throw createError({ statusCode: 404, statusMessage: 'Movement not found.' })
  }
  if (source.driverId !== auth.driverId) {
    throw createError({ statusCode: 403, statusMessage: 'This movement belongs to another driver.' })
  }
  if (!(['IN_TRANSIT', 'DROPOFF_IN_PROGRESS'] as string[]).includes(source.status)) {
    throw createError({ statusCode: 409, statusMessage: 'Finish the empty inbound before starting a swap.' })
  }
  if (source.isLoaded || source.kind === 'BARE_CHASSIS') {
    throw createError({ statusCode: 409, statusMessage: 'A swap starts from an empty inbound to a customer.' })
  }
  if (!source.destinationLocationId) {
    throw createError({ statusCode: 409, statusMessage: 'Set a drop-off on this trip before swapping.' })
  }
  if (originLocationId !== source.destinationLocationId) {
    const destIds = await locationIdsAtSameAddress(tx, auth.companyId, source.destinationLocationId)
    if (!destIds.includes(originLocationId)) {
      throw createError({ statusCode: 409, statusMessage: 'Pick up the load at the customer you are heading to.' })
    }
  }
  return source
}

export async function loadOwnedTrip(
  tx: DbExecutor,
  auth: AuthContext & { driverId: string },
  tripId: string,
): Promise<Trip> {
  const [trip] = await tx
    .select()
    .from(trips)
    .where(and(eq(trips.id, tripId), eq(trips.companyId, auth.companyId)))
    .limit(1)

  if (!trip) {
    throw createError({ statusCode: 404, statusMessage: 'Movement not found.' })
  }
  if (trip.driverId !== auth.driverId) {
    throw createError({ statusCode: 403, statusMessage: 'This movement belongs to another driver.' })
  }
  return trip
}

/** Reads the pool and container status captured on PICKUP_STARTED so cancel can restore them. */
async function previousPickupState(
  tx: DbExecutor,
  companyId: string,
  tripId: string,
  containerId: string | null,
): Promise<{ activePoolState: Container['activePoolState'], containerStatus: ContainerStatus, chassisId: string | null }> {
  const [event] = await tx
    .select({ payload: containerEvents.payload, occurredAt: containerEvents.occurredAt })
    .from(containerEvents)
    .where(and(
      eq(containerEvents.companyId, companyId),
      eq(containerEvents.tripId, tripId),
      eq(containerEvents.eventType, 'PICKUP_STARTED'),
    ))
    .limit(1)

  const previous = event?.payload?.previousState
  const previousStatus = event?.payload?.previousContainerStatus
  // Never hand a container back to a driver claim that is itself leftover.
  const held = previous === 'PICKUP_IN_PROGRESS' || previous === 'DRIVER_CUSTODY'

  // The chassis the box was parked on. Pickups started before this was
  // recorded fall back to the chassis its last drop-off left under it.
  let chassisId: string | null = null
  const recorded = event?.payload?.previousChassisId
  if (event?.payload && 'previousChassisId' in event.payload) {
    chassisId = typeof recorded === 'string' ? recorded : null
  }
  else if (containerId && event) {
    const [drop] = await tx
      .select({ chassisId: containerEvents.chassisId, payload: containerEvents.payload })
      .from(containerEvents)
      .where(and(
        eq(containerEvents.companyId, companyId),
        eq(containerEvents.containerId, containerId),
        eq(containerEvents.eventType, 'DROPOFF_CONFIRMED'),
        lt(containerEvents.occurredAt, event.occurredAt),
      ))
      .orderBy(desc(containerEvents.occurredAt))
      .limit(1)
    chassisId = drop?.payload?.retainChassis === false ? null : (drop?.chassisId ?? null)
  }

  return {
    activePoolState: typeof previous === 'string' && !held ? (previous as Container['activePoolState']) : 'INACTIVE',
    containerStatus: typeof previousStatus === 'string' ? (previousStatus as ContainerStatus) : 'AVAILABLE',
    chassisId,
  }
}

async function resolvePickupDestination(
  tx: DbExecutor,
  companyId: string,
  trip: Trip,
  destinationLocationId: string | null | undefined,
): Promise<string | null> {
  const nextId = destinationLocationId ?? trip.destinationLocationId
  if (!nextId) return null
  if (nextId === trip.originLocationId) {
    throw createError({
      statusCode: 422,
      statusMessage: 'Drop-off must be a different location from pickup.',
    })
  }
  await loadLocation(tx, companyId, nextId)
  return nextId
}

async function loadLocation(
  tx: DbExecutor,
  companyId: string,
  locationId: string,
): Promise<Location> {
  const [location] = await tx
    .select()
    .from(locations)
    .where(and(eq(locations.id, locationId), eq(locations.companyId, companyId)))
    .limit(1)

  if (!location) {
    throw createError({ statusCode: 404, statusMessage: 'Drop-off location not found.' })
  }
  return location
}

/** Permanently remove a finished trip (history delete). */
export async function discardFinishedTrip(db: Database, companyId: string, tripId: string) {
  await db.transaction(async (tx) => {
    await discardTrip(tx, companyId, tripId)
  })
}

/** Drop a trip row. Child stops cascade; dispatch tasks lose the trip link. */
async function discardTrip(tx: DbExecutor, companyId: string, tripId: string) {
  const now = new Date()
  await tx
    .update(containers)
    .set({ activeMovementId: null, updatedAt: now })
    .where(and(eq(containers.companyId, companyId), eq(containers.activeMovementId, tripId)))
  await tx
    .update(trips)
    .set({ swapPairTripId: null, updatedAt: now })
    .where(eq(trips.swapPairTripId, tripId))
  await tx.delete(trips).where(and(eq(trips.id, tripId), eq(trips.companyId, companyId)))
}

/** Resolves the trip/container pair touched by an already-stored event id. */
async function loadTripByEvent(
  tx: DbExecutor,
  companyId: string,
  eventId: string,
): Promise<{ trip: Trip, container: Container | null } | null> {
  const [event] = await tx
    .select({ tripId: containerEvents.tripId, containerId: containerEvents.containerId })
    .from(containerEvents)
    .where(and(eq(containerEvents.id, eventId), eq(containerEvents.companyId, companyId)))
    .limit(1)

  if (!event?.tripId) return null

  const [trip] = await tx.select().from(trips).where(eq(trips.id, event.tripId)).limit(1)
  if (!trip) return null
  if (!event.containerId) return { trip, container: null }

  const [container] = await tx.select().from(containers).where(eq(containers.id, event.containerId)).limit(1)
  return { trip, container: container ?? null }
}

async function assertChassisAvailable(
  tx: DbExecutor,
  companyId: string,
  chassisId: string,
  containerId: string | null,
  alsoAllowContainerId?: string | null,
): Promise<void> {
  const [record] = await tx
    .select()
    .from(chassisTable)
    .where(and(eq(chassisTable.id, chassisId), eq(chassisTable.companyId, companyId)))
    .limit(1)

  if (!record) {
    throw createError({ statusCode: 404, statusMessage: 'Chassis not found.' })
  }
  if (record.outOfService) {
    throw createError({ statusCode: 409, statusMessage: `Chassis ${record.number} is flagged out of service.` })
  }
  if (
    record.currentContainerId
    && record.currentContainerId !== containerId
    && record.currentContainerId !== alsoAllowContainerId
  ) {
    const [box] = await tx
      .select({ number: containers.number, numberNormalized: containers.numberNormalized })
      .from(containers)
      .where(eq(containers.id, record.currentContainerId))
      .limit(1)
    const raw = box?.numberNormalized ?? box?.number ?? ''
    const label = formatContainerNumber(raw) || raw || 'another container'
    throw createError({
      statusCode: 409,
      statusMessage: `Chassis ${record.number} is already attached to container number ${label}.`,
      data: {
        currentContainerId: record.currentContainerId,
        currentContainerNumber: raw || null,
      },
    })
  }
}

async function recordChassisHang(
  tx: DbExecutor,
  auth: AuthContext,
  input: {
    containerId: string | null
    chassisId: string
    tripId?: string | null
    locationId?: string | null
    kind: 'ATTACH' | 'DETACH'
    now: Date
  },
): Promise<void> {
  await recordEvent(tx, {
    id: crypto.randomUUID(),
    companyId: auth.companyId,
    containerId: input.containerId,
    eventType: input.kind === 'ATTACH' ? 'CHASSIS_ATTACH' : 'CHASSIS_DETACH',
    occurredAt: input.now,
    actorUserId: auth.userId,
    actorDriverId: auth.driverId,
    tripId: input.tripId ?? null,
    locationId: input.locationId ?? null,
    chassisId: input.chassisId,
  })
}
