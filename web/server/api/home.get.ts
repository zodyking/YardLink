import { and, desc, eq, gte, inArray, ne, notInArray, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { chassis, containers, locations, trips } from '../database/schema'
import type { Trip } from '../database/schema'
import { findActiveTrips } from '../services/movements'
import { countHomeDayTally } from '#shared/utils/home-tally'
import { calendarDateInZone } from '#shared/utils/sms-task'
import { effectiveContainerStatus } from '#shared/utils/service-life'
import { companyTimezone, listOpenTasksForHome } from '../services/tasks'
import { requireDriver } from '../utils/session'
import { loadCompanySettings } from '../utils/settings'

type Db = ReturnType<typeof useDb>

function withNumericPin<T extends { latitude: string | null, longitude: string | null }>(place: T) {
  return {
    ...place,
    latitude: place.latitude == null ? null : Number(place.latitude),
    longitude: place.longitude == null ? null : Number(place.longitude),
  }
}

async function bundleTrip(db: Db, trip: Trip) {
  const [container] = trip.containerId
    ? await db.select().from(containers).where(eq(containers.id, trip.containerId)).limit(1)
    : []

  const [origin] = trip.originLocationId
    ? await db.select({
        id: locations.id,
        name: locations.name,
        type: locations.type,
        mainPhone: locations.mainPhone,
        contactPhone: locations.contactPhone,
        contactName: locations.contactName,
        // The circle the phone watches to start the trip when the driver leaves.
        latitude: locations.latitude,
        longitude: locations.longitude,
        arrivalRadiusM: locations.arrivalRadiusM,
        addressLine1: locations.addressLine1,
        city: locations.city,
        state: locations.state,
        postalCode: locations.postalCode,
      }).from(locations).where(eq(locations.id, trip.originLocationId)).limit(1)
    : []

  const [destination] = trip.destinationLocationId
    ? await db.select({
        id: locations.id,
        name: locations.name,
        type: locations.type,
        mainPhone: locations.mainPhone,
        contactPhone: locations.contactPhone,
        contactName: locations.contactName,
        // The circle the phone watches to record the arrival.
        latitude: locations.latitude,
        longitude: locations.longitude,
        arrivalRadiusM: locations.arrivalRadiusM,
        // The address, so a site with no pin can still be found by the phone.
        addressLine1: locations.addressLine1,
        city: locations.city,
        state: locations.state,
        postalCode: locations.postalCode,
      }).from(locations).where(eq(locations.id, trip.destinationLocationId)).limit(1)
    : []

  const [chassisRow] = trip.chassisId
    ? await db.select({ id: chassis.id, number: chassis.number }).from(chassis).where(eq(chassis.id, trip.chassisId)).limit(1)
    : []

  return {
    trip,
    container: container ?? null,
    // Coordinates are numeric in the database, which the driver reads as
    // plain numbers, not the strings the driver would choke on.
    origin: origin ? withNumericPin(origin) : null,
    destination: destination ? withNumericPin(destination) : null,
    chassis: chassisRow ?? null,
  }
}

type BundledTrip = Awaited<ReturnType<typeof bundleTrip>>

/**
 * The next step, one at a time: finish the pickup, set the drop-off, Start
 * Trip (stamps leaving), Arrive (stamps reaching the drop-off), then Drop Off.
 * `api` marks a step that is a single tap, posted without opening a screen.
 */
function tripPrimaryAction(bundle: BundledTrip) {
  const trip = bundle.trip
  if (trip.status === 'PICKUP_IN_PROGRESS') {
    return { label: 'Continue pickup', to: `/pickups/new?trip=${trip.id}` }
  }
  if (!bundle.destination) {
    return { label: 'Set drop-off', to: `/trips/${trip.id}/destination` }
  }
  if (!trip.dispatchedAt && !trip.arrivedAt) {
    return { label: 'Start Trip', to: `/trips/${trip.id}/dispatch`, api: `/api/trips/${trip.id}/dispatch` }
  }
  if (!trip.arrivedAt) {
    return { label: 'Arrive', to: `/trips/${trip.id}/arrive`, api: `/api/trips/${trip.id}/arrive` }
  }
  return { label: trip.kind === 'BOBTAIL' ? 'Finish Trip' : 'Drop Off', to: `/trips/${trip.id}/dropoff` }
}

function withPrimaryAction(bundle: BundledTrip, extraLive: BundledTrip | null) {
  const continuePickup = bundle.trip.status === 'PICKUP_IN_PROGRESS'
    ? bundle
    : extraLive?.trip.status === 'PICKUP_IN_PROGRESS'
      ? extraLive
      : null
  const arriveTrip = !bundle.trip.isLoaded && bundle.trip.status !== 'PICKUP_IN_PROGRESS'
    ? bundle
    : extraLive && !extraLive.trip.isLoaded && extraLive.trip.status !== 'PICKUP_IN_PROGRESS'
      ? extraLive
      : bundle

  return {
    ...bundle,
    primaryAction: tripPrimaryAction(continuePickup ?? arriveTrip),
  }
}

/**
 * Everything the driver home screen needs in one round trip — the active
 * movement, open dispatch tasks, and the recent lists that let a driver
 * avoid typing.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const db = useDb()

  const timezone = await companyTimezone(db, auth.companyId)
  const todayIso = calendarDateInZone(new Date(), timezone)

  const [liveTrips, todayTasks, settings] = await Promise.all([
    findActiveTrips(db, auth.companyId, auth.driverId),
    listOpenTasksForHome(db, auth, todayIso),
    loadCompanySettings(db),
  ])

  const liveBundles = await Promise.all(liveTrips.map(trip => bundleTrip(db, trip)))
  const emptyLive = liveBundles.find(item => !item.trip.isLoaded && item.trip.kind === 'CONTAINER')
  const primary = emptyLive ?? liveBundles[0] ?? null
  const partner = primary
    ? liveBundles.find(item => item.trip.id !== primary.trip.id) ?? null
    : null

  const active = primary ? withPrimaryAction(primary, partner) : null
  const swapPartner = partner
    ? {
        ...partner,
        primaryAction: tripPrimaryAction(partner),
      }
    : null

  /** Last arrive from this driver, while Home still has no live trip. */
  let recentCompleted = null
  if (!primary) {
    const since = new Date(Date.now() - 12 * 60 * 60 * 1000)
    const [completedTrip] = await db
      .select()
      .from(trips)
      .where(and(
        eq(trips.companyId, auth.companyId),
        eq(trips.driverId, auth.driverId),
        inArray(trips.status, ['DROPPED_OFF', 'COMPLETED']),
        or(gte(trips.droppedOffAt, since), gte(trips.completedAt, since)),
      ))
      .orderBy(desc(trips.droppedOffAt), desc(trips.completedAt), desc(trips.updatedAt))
      .limit(1)

    if (completedTrip) recentCompleted = await bundleTrip(db, completedTrip)
  }

  const originLoc = alias(locations, 'home_origin')
  const destLoc = alias(locations, 'home_dest')
  const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
  const dayTrips = await db
    .select({
      id: trips.id,
      createdAt: trips.createdAt,
      pickedUpAt: trips.pickedUpAt,
      droppedOffAt: trips.droppedOffAt,
      swapPairTripId: trips.swapPairTripId,
      originState: originLoc.state,
      originPostalCode: originLoc.postalCode,
      destinationState: destLoc.state,
      destinationPostalCode: destLoc.postalCode,
    })
    .from(trips)
    .leftJoin(originLoc, eq(originLoc.id, trips.originLocationId))
    .leftJoin(destLoc, eq(destLoc.id, trips.destinationLocationId))
    .where(and(
      eq(trips.companyId, auth.companyId),
      eq(trips.driverId, auth.driverId),
      notInArray(trips.status, ['DRAFT', 'CANCELLED']),
      or(
        gte(trips.createdAt, since),
        gte(trips.pickedUpAt, since),
        gte(trips.droppedOffAt, since),
      ),
    ))
  const dayTally = countHomeDayTally(dayTrips, todayIso, timezone)

  const recentContainers = await db
    .select({
      id: containers.id,
      number: containers.number,
      activePoolState: containers.activePoolState,
      isLoaded: containers.isLoaded,
      containerStatus: containers.containerStatus,
      lastActivityAt: containers.lastActivityAt,
      locationName: locations.name,
      locationType: locations.type,
    })
    .from(containers)
    .leftJoin(locations, eq(locations.id, containers.currentLocationId))
    .where(and(eq(containers.companyId, auth.companyId), ne(containers.activePoolState, 'INACTIVE')))
    .orderBy(desc(containers.lastActivityAt))
    .limit(5)

  const recentLocations = await db
    .select({ id: locations.id, name: locations.name, type: locations.type, city: locations.city })
    .from(locations)
    .where(and(eq(locations.companyId, auth.companyId), eq(locations.status, 'ACTIVE')))
    .orderBy(desc(locations.updatedAt))
    .limit(5)

  const recentTrips = await db
    .select({
      id: trips.id,
      reference: trips.reference,
      status: trips.status,
      completedAt: trips.completedAt,
      createdAt: trips.createdAt,
      containerNumber: containers.number,
    })
    .from(trips)
    .leftJoin(containers, eq(containers.id, trips.containerId))
    .where(and(
      eq(trips.driverId, auth.driverId),
      inArray(trips.status, ['COMPLETED', 'DROPPED_OFF', 'EXCEPTION']),
    ))
    .orderBy(desc(trips.createdAt))
    .limit(5)

  return {
    driver: { name: auth.fullName, firstName: auth.firstName, company: auth.companyName },
    stats: { bridgeCrosses: dayTally.bridgeCrosses, swaps: dayTally.swaps },
    todayIso,
    todayTasks,
    active,
    swapPartner,
    recentCompleted,
    recentContainers: recentContainers.map(row => ({
      ...row,
      containerStatus: effectiveContainerStatus({
        containerStatus: row.containerStatus,
        activePoolState: row.activePoolState,
        locationType: row.locationType,
      }),
    })),
    recentLocations,
    recentTrips,
    // TODO(Phase 2): replaced by the real Dexie outbox depth.
    pendingSync: { events: 0, photos: 0 },
    bridgeCrossingTimesEnabled: settings.bridgeCrossingTimesEnabled,
  }
})
