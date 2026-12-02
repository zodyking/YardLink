import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { Database, DbExecutor } from '../utils/db'
import {
  chassis,
  containers,
  locations,
  trips,
} from '../database/schema'
import type { Container, Location } from '../database/schema'
import { eventExists, recordEvent } from './events'
import type { AuthContext } from '../utils/session'
import {
  formatChassisNumber,
  formatContainerNumber,
  isCompleteChassisNumber,
  normalizeChassisNumber,
  validateContainerNumber,
} from '#shared/utils/iso6346'
import { CONTAINER_TYPES, type ContainerType, type EquipmentType } from '#shared/utils/domain'
import { containerHasDriverClaim } from '#shared/utils/driver-hold'
import { containerStatusAtLocation } from '#shared/utils/service-life'
import { LOADED_SEAL_REQUIRED, missingLoadedSeal, sealForLoad } from '#shared/utils/seal'

function asNumber(value: string | number | null | undefined): number | null {
  if (value == null || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

async function loadLocation(tx: DbExecutor, auth: AuthContext, locationId: string): Promise<Location> {
  const [location] = await tx.select().from(locations).where(eq(locations.id, locationId)).limit(1)
  if (!location || location.companyId !== auth.companyId || location.deletedAt) {
    throw createError({ statusCode: 404, statusMessage: 'Location not found.' })
  }
  return location
}

export interface AddContainerAtLocationInput {
  eventId: string
  locationId: string
  containerNumber: string
  containerType: ContainerType
  equipmentType: EquipmentType
  isLoaded: boolean
  sealNumber?: string | null
  chassisNumber?: string | null
  /** Audit / yard count: unhang this chassis from another box first. */
  releaseHeldChassis?: boolean
}

async function findOrCreateChassis(
  tx: DbExecutor,
  auth: AuthContext,
  rawNumber: string,
) {
  if (!isCompleteChassisNumber(rawNumber)) {
    throw createError({
      statusCode: 422,
      statusMessage: 'A chassis number is four letters then six digits.',
    })
  }
  const numberNormalized = normalizeChassisNumber(rawNumber)
  const [existing] = await tx
    .select()
    .from(chassis)
    .where(and(
      eq(chassis.companyId, auth.companyId),
      eq(chassis.numberNormalized, numberNormalized),
      isNull(chassis.deletedAt),
    ))
    .limit(1)
    .for('update')

  if (existing) {
    if (existing.outOfService) {
      throw createError({
        statusCode: 409,
        statusMessage: `Chassis ${existing.number} is flagged out of service.`,
      })
    }
    return { unit: existing, created: false }
  }

  const [created] = await tx
    .insert(chassis)
    .values({
      companyId: auth.companyId,
      number: numberNormalized,
      numberNormalized,
      status: 'AVAILABLE',
    })
    .returning()
  return { unit: created!, created: true }
}

const LIVE_ADD_TRIP_STATUSES = ['PICKUP_IN_PROGRESS', 'IN_TRANSIT', 'DROPOFF_IN_PROGRESS'] as const

async function parkChassisAtLocation(
  tx: DbExecutor,
  auth: AuthContext,
  input: {
    unit: typeof chassis.$inferSelect
    locationId: string
    containerId: string | null
    now: Date
    releaseHeld?: boolean
  },
) {
  const holderId = input.unit.currentContainerId
  if (holderId && holderId !== input.containerId) {
    const [box] = await tx
      .select({ number: containers.number, numberNormalized: containers.numberNormalized })
      .from(containers)
      .where(eq(containers.id, holderId))
      .limit(1)
    const raw = box?.numberNormalized ?? box?.number ?? ''
    const label = formatContainerNumber(raw) || raw || 'another container'
    if (!input.releaseHeld) {
      throw createError({
        statusCode: 409,
        statusMessage: `That chassis is already attached to container number ${label}.`,
        data: {
          currentContainerId: holderId,
          currentContainerNumber: raw || null,
        },
      })
    }

    const [live] = await tx
      .select({ id: trips.id })
      .from(trips)
      .where(and(
        eq(trips.companyId, auth.companyId),
        eq(trips.chassisId, input.unit.id),
        inArray(trips.status, [...LIVE_ADD_TRIP_STATUSES]),
      ))
      .limit(1)
    if (live) {
      throw createError({
        statusCode: 409,
        statusMessage: 'That chassis is on a live trip. Finish or cancel the movement first.',
      })
    }

    await tx
      .update(chassis)
      .set({
        currentContainerId: null,
        status: 'AVAILABLE',
        updatedAt: input.now,
      })
      .where(and(eq(chassis.id, input.unit.id), eq(chassis.companyId, auth.companyId)))

    if (box) {
      await recordEvent(
        tx,
        {
          id: crypto.randomUUID(),
          companyId: auth.companyId,
          containerId: holderId,
          eventType: 'CHASSIS_DETACH',
          actorUserId: auth.userId,
          actorDriverId: auth.driverId,
          chassisId: input.unit.id,
          payload: { releasedChassisId: input.unit.id, source: 'audit-override' },
        },
        { currentChassisId: null },
      )
    }
  }
  if (input.unit.status === 'IN_USE' && !input.containerId) {
    throw createError({
      statusCode: 409,
      statusMessage: 'That chassis is on a live trip. Finish or cancel the movement first.',
    })
  }

  await tx
    .update(chassis)
    .set({
      currentContainerId: input.containerId,
      currentLocationId: input.locationId,
      status: 'AVAILABLE',
      updatedAt: input.now,
    })
    .where(and(eq(chassis.id, input.unit.id), eq(chassis.companyId, auth.companyId)))
}

/** Drop leftover live trips so an on-site add can record the box where it sits. */
async function closeLiveTripsForContainer(
  tx: DbExecutor,
  companyId: string,
  containerId: string,
) {
  const live = await tx
    .select({ id: trips.id })
    .from(trips)
    .where(and(
      eq(trips.companyId, companyId),
      eq(trips.containerId, containerId),
      inArray(trips.status, [...LIVE_ADD_TRIP_STATUSES]),
    ))

  const now = new Date()
  for (const trip of live) {
    await tx
      .update(containers)
      .set({ activeMovementId: null, updatedAt: now })
      .where(and(eq(containers.companyId, companyId), eq(containers.activeMovementId, trip.id)))
    await tx
      .update(trips)
      .set({ swapPairTripId: null, updatedAt: now })
      .where(eq(trips.swapPairTripId, trip.id))
    await tx
      .delete(trips)
      .where(and(eq(trips.id, trip.id), eq(trips.companyId, companyId)))
  }
}

async function followChassisWithContainer(
  tx: DbExecutor,
  auth: AuthContext,
  containerId: string,
  locationId: string,
  now: Date,
) {
  const [box] = await tx.select().from(containers).where(eq(containers.id, containerId)).limit(1)
  if (!box?.currentChassisId) return
  await tx
    .update(chassis)
    .set({
      currentContainerId: containerId,
      currentLocationId: locationId,
      status: 'AVAILABLE',
      updatedAt: now,
    })
    .where(and(eq(chassis.id, box.currentChassisId), eq(chassis.companyId, auth.companyId)))
}

/**
 * Record a container at a location without a trip — used when a box is
 * already on site, the same as a drop-off with no trip behind it.
 */
export async function addContainerAtLocation(
  db: Database,
  auth: AuthContext,
  input: AddContainerAtLocationInput,
): Promise<{ container: Container, outcome: 'CREATE' | 'REACTIVATE' | 'MOVE', replayed: boolean }> {
  const validation = validateContainerNumber(input.containerNumber)
  if (!validation.structureValid) {
    throw createError({
      statusCode: 422,
      statusMessage: validation.errors[0] ?? 'Container number is not a valid ISO 6346 identifier.',
    })
  }
  const numberNormalized = validation.normalized

  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) {
      const [existing] = await tx
        .select()
        .from(containers)
        .where(and(eq(containers.companyId, auth.companyId), eq(containers.numberNormalized, numberNormalized)))
        .limit(1)
      if (existing) return { container: existing, outcome: 'MOVE' as const, replayed: true }
    }

    const location = await loadLocation(tx, auth, input.locationId)
    const now = new Date()
    const typedChassis = input.chassisNumber?.trim() || ''
    const reservedChassis = typedChassis
      ? (await findOrCreateChassis(tx, auth, typedChassis)).unit
      : null

    const [existing] = await tx
      .select()
      .from(containers)
      .where(and(eq(containers.companyId, auth.companyId), eq(containers.numberNormalized, numberNormalized)))
      .limit(1)
      .for('update')

    if (existing) {
      await closeLiveTripsForContainer(tx, auth.companyId, existing.id)
    }

    let container = existing
    let outcome: 'CREATE' | 'REACTIVATE' | 'MOVE' = 'MOVE'

    const sealNumber = sealForLoad(input.isLoaded, input.sealNumber ?? container?.sealNumber)
    if (missingLoadedSeal(input.isLoaded, sealNumber)) {
      throw createError({ statusCode: 422, statusMessage: LOADED_SEAL_REQUIRED })
    }

    const onSiteStatus = containerStatusAtLocation(location.type)

    if (!container) {
      const formatted = `${numberNormalized.slice(0, 4)} ${numberNormalized.slice(4, 10)}-${numberNormalized.slice(10)}`
      const [created] = await tx
        .insert(containers)
        .values({
          companyId: auth.companyId,
          number: formatted,
          numberNormalized,
          checkDigitValid: validation.checkDigitValid,
          containerType: input.containerType,
          equipmentType: input.equipmentType,
          isLoaded: input.isLoaded,
          sealNumber,
          containerStatus: onSiteStatus,
          activePoolState: 'AT_LOCATION',
          currentLocationId: location.id,
          activatedAt: now,
          lastActivityAt: now,
          createdByUserId: auth.userId,
        })
        .returning()
      container = created!
      outcome = 'CREATE'
    }
    else if (container.activePoolState === 'INACTIVE' || container.deletedAt) {
      outcome = 'REACTIVATE'
    }
    else if (container.currentLocationId !== location.id) {
      outcome = 'MOVE'
    }

    await recordEvent(
      tx,
      {
        id: input.eventId,
        companyId: auth.companyId,
        containerId: container.id,
        eventType: outcome === 'MOVE' && container.currentLocationId === location.id ? 'YARD_MOVE' : 'GATE_IN',
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        locationId: location.id,
        chassisId: reservedChassis?.id ?? container.currentChassisId ?? null,
        source: auth.role === 'ADMIN' ? 'ADMIN_EDIT' : 'MANUAL',
        payload: {
          outcome,
          chassisNumber: reservedChassis
            ? (formatChassisNumber(reservedChassis.number) || reservedChassis.number)
            : null,
          sealNumber,
        },
      },
      {
        activePoolState: 'AT_LOCATION',
        currentDriverId: null,
        currentLocationId: location.id,
        activeMovementId: null,
        isLoaded: input.isLoaded,
        sealNumber,
        containerStatus: onSiteStatus,
        deletedAt: null,
        currentChassisId: reservedChassis?.id ?? container.currentChassisId ?? null,
        activatedAt: container.activatedAt ?? now,
        releasedAt: null,
      },
    )

    if (outcome === 'CREATE' || outcome === 'REACTIVATE') {
      await recordEvent(tx, {
        id: crypto.randomUUID(),
        companyId: auth.companyId,
        containerId: container.id,
        eventType: 'ACTIVATED',
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        locationId: location.id,
        source: auth.role === 'ADMIN' ? 'ADMIN_EDIT' : 'MANUAL',
      })
    }

    if (reservedChassis) {
      if (container.currentChassisId && container.currentChassisId !== reservedChassis.id) {
        await tx
          .update(chassis)
          .set({ currentContainerId: null, status: 'AVAILABLE', updatedAt: now })
          .where(and(eq(chassis.id, container.currentChassisId), eq(chassis.companyId, auth.companyId)))
      }
      await parkChassisAtLocation(tx, auth, {
        unit: reservedChassis,
        locationId: location.id,
        containerId: container.id,
        now,
        releaseHeld: Boolean(input.releaseHeldChassis),
      })
    }
    else {
      await followChassisWithContainer(tx, auth, container.id, location.id, now)
    }

    const [updated] = await tx.select().from(containers).where(eq(containers.id, container.id)).limit(1)
    return { container: updated!, outcome, replayed: false }
  })
}

export async function addChassisAtLocation(
  db: Database,
  auth: AuthContext,
  input: { eventId: string, locationId: string, chassisNumber: string, releaseHeldChassis?: boolean },
): Promise<{ chassis: typeof chassis.$inferSelect, created: boolean, replayed: boolean }> {
  return db.transaction(async (tx) => {
    const location = await loadLocation(tx, auth, input.locationId)
    const now = new Date()
    const { unit, created } = await findOrCreateChassis(tx, auth, input.chassisNumber)

    if (await eventExists(tx, auth.companyId, input.eventId)) {
      return { chassis: unit, created: false, replayed: true }
    }

    await parkChassisAtLocation(tx, auth, {
      unit,
      locationId: location.id,
      containerId: null,
      now,
      releaseHeld: Boolean(input.releaseHeldChassis),
    })

    await recordEvent(tx, {
      id: input.eventId,
      companyId: auth.companyId,
      eventType: 'GATE_IN',
      actorUserId: auth.userId,
      actorDriverId: auth.driverId,
      locationId: location.id,
      chassisId: unit.id,
      source: auth.role === 'ADMIN' ? 'ADMIN_EDIT' : 'MANUAL',
      payload: {
        outcome: unit.currentLocationId === location.id ? 'PARK' : 'MOVE',
        chassisNumber: formatChassisNumber(unit.number) || unit.number,
      },
    })

    const [updated] = await tx.select().from(chassis).where(eq(chassis.id, unit.id)).limit(1)
    return { chassis: updated!, created, replayed: false }
  })
}

export async function moveContainerToLocation(
  db: Database,
  auth: AuthContext,
  input: { eventId: string, containerId: string, destinationLocationId: string },
): Promise<{ container: Container, outcome: 'CREATE' | 'REACTIVATE' | 'MOVE', replayed: boolean }> {
  const [container] = await db.select().from(containers).where(eq(containers.id, input.containerId)).limit(1)
  if (!container || container.companyId !== auth.companyId || container.deletedAt) {
    throw createError({ statusCode: 404, statusMessage: 'Container not found.' })
  }
  if (containerHasDriverClaim(container)) {
    // A cancelled or deleted trip can leave its claim behind. Only a trip that
    // is really still live should block the move; otherwise clear the claim.
    const [live] = await db
      .select({ id: trips.id })
      .from(trips)
      .where(and(
        eq(trips.companyId, auth.companyId),
        inArray(trips.status, ['PICKUP_IN_PROGRESS', 'IN_TRANSIT', 'DROPOFF_IN_PROGRESS']),
        or(
          eq(trips.containerId, container.id),
          container.activeMovementId ? eq(trips.id, container.activeMovementId) : sql`false`,
        ),
      ))
      .limit(1)
    if (live) {
      throw createError({
        statusCode: 409,
        statusMessage: 'A driver currently holds this container. Finish or cancel that movement first.',
      })
    }
    const parked = Boolean(container.currentLocationId)
    await db
      .update(containers)
      .set({
        currentDriverId: null,
        activeMovementId: null,
        activePoolState: parked ? 'AT_LOCATION' : 'EXCEPTION',
        updatedAt: new Date(),
        version: sql`${containers.version} + 1`,
      })
      .where(and(eq(containers.id, container.id), eq(containers.companyId, auth.companyId)))
    container.currentDriverId = null
    container.activeMovementId = null
    container.activePoolState = parked ? 'AT_LOCATION' : 'EXCEPTION'
  }
  if (container.doNotMove) {
    throw createError({
      statusCode: 409,
      statusMessage: 'This container is flagged do not move.',
    })
  }
  if (!container.currentLocationId) {
    throw createError({
      statusCode: 409,
      statusMessage: 'This container is in transit. Arrive it before moving it between yards.',
    })
  }
  if (container.currentLocationId === input.destinationLocationId) {
    throw createError({
      statusCode: 409,
      statusMessage: 'This container is already at that location.',
    })
  }

  let chassisNumber: string | null = null
  if (container.currentChassisId) {
    const [unit] = await db.select().from(chassis).where(eq(chassis.id, container.currentChassisId)).limit(1)
    chassisNumber = unit?.number ?? null
  }

  return addContainerAtLocation(db, auth, {
    eventId: input.eventId,
    locationId: input.destinationLocationId,
    containerNumber: container.number,
    containerType: container.containerType,
    equipmentType: container.equipmentType,
    isLoaded: container.isLoaded,
    sealNumber: container.sealNumber,
    chassisNumber,
  })
}

/**
 * Put a parked container back on its chassis when the two lost their link:
 * one already at the box's location, or one typed in (created when new). The
 * chassis comes to the box's location, and history gets a correction row.
 */
export async function linkChassisToContainer(
  db: Database,
  auth: AuthContext,
  input: { eventId: string, containerId: string, chassisNumber: string, releaseHeldChassis?: boolean },
): Promise<{ ok: true, replayed: boolean }> {
  return db.transaction(async (tx) => {
    if (await eventExists(tx, auth.companyId, input.eventId)) return { ok: true as const, replayed: true }

    const [box] = await tx
      .select()
      .from(containers)
      .where(and(eq(containers.id, input.containerId), eq(containers.companyId, auth.companyId), isNull(containers.deletedAt)))
      .limit(1)
      .for('update')
    if (!box) throw createError({ statusCode: 404, statusMessage: 'Container not found.' })
    if (!box.currentLocationId || containerHasDriverClaim(box)) {
      throw createError({ statusCode: 409, statusMessage: 'This container is on a trip. Link its chassis once it is parked.' })
    }
    if (box.currentChassisId) {
      throw createError({ statusCode: 409, statusMessage: 'This container is already on a chassis. Edit it to change the chassis.' })
    }

    const { unit } = await findOrCreateChassis(tx, auth, input.chassisNumber)
    const [live] = await tx
      .select({ id: trips.id })
      .from(trips)
      .where(and(
        eq(trips.companyId, auth.companyId),
        eq(trips.chassisId, unit.id),
        inArray(trips.status, [...LIVE_ADD_TRIP_STATUSES]),
      ))
      .limit(1)
    if (live) {
      throw createError({ statusCode: 409, statusMessage: 'That chassis is on a live trip. Finish or cancel the movement first.' })
    }

    const now = new Date()
    await parkChassisAtLocation(tx, auth, {
      unit,
      locationId: box.currentLocationId,
      containerId: box.id,
      now,
      releaseHeld: Boolean(input.releaseHeldChassis),
    })

    await recordEvent(
      tx,
      {
        id: input.eventId,
        companyId: auth.companyId,
        containerId: box.id,
        eventType: 'CHASSIS_ATTACH',
        occurredAt: now,
        actorUserId: auth.userId,
        actorDriverId: auth.driverId,
        locationId: box.currentLocationId,
        chassisId: unit.id,
        source: auth.role === 'ADMIN' ? 'ADMIN_EDIT' : 'MANUAL',
        payload: { correction: true },
        notes: 'Chassis linked as a correction.',
      },
      { currentChassisId: unit.id },
    )
    return { ok: true as const, replayed: false }
  })
}
