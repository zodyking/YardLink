import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { containers, chassis, drivers, locations, trips, users } from '../../database/schema'
import { requireAuth } from '../../utils/session'
import { countContainersByType, emptyTypeCounts, LOCATION_TYPES } from '#shared/utils/domain'
import { equipmentSearchNeedle } from '#shared/utils/location-search'

const querySchema = z.object({
  q: z.string().trim().max(120).optional(),
  type: z.enum(LOCATION_TYPES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  includeUncategorized: z.enum(['1', 'true']).optional(),
  /** Skip container occupancy — pickup / drop-off pickers only need the site list. */
  lite: z.enum(['1', 'true']).optional(),
})

/** Shared location pool with live occupancy and brand counts. */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const query = readValidatedQuery(event, querySchema)
  const db = useDb()

  const filters = [eq(locations.companyId, auth.companyId), isNull(locations.deletedAt)]
  if (!query.includeUncategorized) filters.push(eq(locations.isUncategorized, false))
  if (query.type) filters.push(eq(locations.type, query.type))
  const mark = query.q ? equipmentSearchNeedle(query.q) : ''
  const equipmentHits = query.q && mark
    ? await loadEquipmentHits(db, auth.companyId, mark)
    : []
  const equipmentLocationIds = [...new Set(
    equipmentHits.map(item => item.locationId).filter((id): id is string => Boolean(id)),
  )]

  if (query.q) {
    const needle = `%${query.q.toLowerCase()}%`
    const textMatch = or(
      sql`lower(${locations.name}) like ${needle}`,
      sql`lower(coalesce(${locations.addressLine1}, '')) like ${needle}`,
      sql`lower(coalesce(${locations.city}, '')) like ${needle}`,
      sql`lower(coalesce(${locations.locationCode}, '')) like ${needle}`,
    )!
    filters.push(
      equipmentLocationIds.length
        ? or(textMatch, inArray(locations.id, equipmentLocationIds))!
        : textMatch,
    )
  }

  const rows = await db
    .select({
      id: locations.id,
      name: locations.name,
      type: locations.type,
      locationCode: locations.locationCode,
      addressLine1: locations.addressLine1,
      city: locations.city,
      state: locations.state,
      mainPhone: locations.mainPhone,
      contactPhone: locations.contactPhone,
      capacity: locations.capacity,
      status: locations.status,
      isUncategorized: locations.isUncategorized,
      latitude: locations.latitude,
      longitude: locations.longitude,
      arrivalRadiusM: locations.arrivalRadiusM,
    })
    .from(locations)
    .where(and(...filters))
    .orderBy(asc(locations.name))
    .limit(query.limit)

  const locationIds = rows.map(row => row.id)
  const chassisOnSite = locationIds.length
    ? await db
        .select({
          locationId: chassis.currentLocationId,
          count: sql<number>`count(*)::int`,
        })
        .from(chassis)
        .where(and(
          eq(chassis.companyId, auth.companyId),
          inArray(chassis.currentLocationId, locationIds),
          isNull(chassis.deletedAt),
          eq(chassis.outOfService, false),
          isNull(chassis.currentContainerId),
        ))
        .groupBy(chassis.currentLocationId)
    : []
  const chassisByLocation = new Map(
    chassisOnSite
      .filter((row): row is typeof row & { locationId: string } => Boolean(row.locationId))
      .map(row => [row.locationId, Number(row.count)]),
  )

  if (query.lite) {
    return {
      items: rows.map(row => ({
        id: row.id,
        name: row.name,
        type: row.type,
        locationCode: row.locationCode,
        addressLine1: row.addressLine1,
        city: row.city,
        state: row.state,
        mainPhone: row.mainPhone,
        contactPhone: row.contactPhone,
        capacity: row.capacity,
        status: row.status,
        isUncategorized: row.isUncategorized,
        latitude: row.latitude ? Number(row.latitude) : null,
        longitude: row.longitude ? Number(row.longitude) : null,
        arrivalRadiusM: row.arrivalRadiusM,
        occupancy: 0,
        availableChassis: chassisByLocation.get(row.id) ?? 0,
        typeCounts: emptyTypeCounts(),
        containers: [],
        matchedNumbers: numbersAtLocation(equipmentHits, row.id),
      })),
      equipment: equipmentHits,
    }
  }

  const onSite = locationIds.length
    ? await db
        .select({
          id: containers.id,
          number: containers.number,
          numberNormalized: containers.numberNormalized,
          equipmentType: containers.equipmentType,
          containerType: containers.containerType,
          isLoaded: containers.isLoaded,
          currentLocationId: containers.currentLocationId,
          sealNumber: containers.sealNumber,
          currentChassisId: containers.currentChassisId,
          chassisNumber: chassis.number,
        })
        .from(containers)
        .leftJoin(chassis, eq(chassis.id, containers.currentChassisId))
        .where(and(
          eq(containers.companyId, auth.companyId),
          inArray(containers.currentLocationId, locationIds),
          isNull(containers.deletedAt),
          sql`${containers.activePoolState} <> 'INACTIVE'`,
        ))
    : []

  const byLocation = new Map<string, typeof onSite>()
  for (const item of onSite) {
    const key = item.currentLocationId
    if (!key) continue
    const list = byLocation.get(key) ?? []
    list.push(item)
    byLocation.set(key, list)
  }

  const items = rows.map((row) => {
    const mapped = byLocation.get(row.id) ?? []
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      locationCode: row.locationCode,
      addressLine1: row.addressLine1,
      city: row.city,
      state: row.state,
      mainPhone: row.mainPhone,
      contactPhone: row.contactPhone,
      capacity: row.capacity,
      status: row.status,
      isUncategorized: row.isUncategorized,
      latitude: row.latitude ? Number(row.latitude) : null,
      longitude: row.longitude ? Number(row.longitude) : null,
      arrivalRadiusM: row.arrivalRadiusM,
      occupancy: mapped.length,
      availableChassis: chassisByLocation.get(row.id) ?? 0,
      typeCounts: countContainersByType(mapped),
      containers: mapped,
      matchedNumbers: numbersAtLocation(equipmentHits, row.id),
    }
  })

  return {
    items,
    equipment: equipmentHits,
    inTransit: query.q || query.type ? [] : await loadInTransit(db, auth.companyId),
  }
})

/**
 * Boxes riding on a live trip after pickup. They have no location until they
 * are dropped, so the list shows them under a made-up "In Transit" heading;
 * nothing here is a location or is written to history.
 */
async function loadInTransit(db: ReturnType<typeof useDb>, companyId: string) {
  const from = alias(locations, 'transit_from')
  const to = alias(locations, 'transit_to')
  return db
    .select({
      id: containers.id,
      number: containers.number,
      containerType: containers.containerType,
      equipmentType: containers.equipmentType,
      isLoaded: containers.isLoaded,
      chassisNumber: chassis.number,
      tripId: trips.id,
      originName: from.name,
      destinationName: to.name,
      driverName: sql<string | null>`nullif(trim(concat(${users.firstName}, ' ', ${users.lastName})), '')`,
    })
    .from(trips)
    .innerJoin(containers, eq(containers.id, trips.containerId))
    .leftJoin(chassis, eq(chassis.id, containers.currentChassisId))
    .leftJoin(from, eq(from.id, trips.originLocationId))
    .leftJoin(to, eq(to.id, trips.destinationLocationId))
    .leftJoin(drivers, eq(drivers.id, trips.driverId))
    .leftJoin(users, eq(users.id, drivers.userId))
    .where(and(
      eq(trips.companyId, companyId),
      inArray(trips.status, ['IN_TRANSIT', 'DROPOFF_IN_PROGRESS']),
      isNull(containers.currentLocationId),
      isNull(containers.deletedAt),
    ))
    .orderBy(containers.numberNormalized)
}

type LocationEquipmentHit = {
  kind: 'CONTAINER' | 'CHASSIS'
  id: string
  number: string
  locationId: string | null
  locationName: string | null
  containerType: string | null
  equipmentType: string | null
  isLoaded: boolean | null
}

function numbersAtLocation(hits: LocationEquipmentHit[], locationId: string): string[] {
  return hits.filter(item => item.locationId === locationId).map(item => item.number)
}

async function loadEquipmentHits(
  db: ReturnType<typeof useDb>,
  companyId: string,
  mark: string,
): Promise<LocationEquipmentHit[]> {
  const needle = `%${mark}%`
  const boxes = await db
    .select({
      id: containers.id,
      number: containers.number,
      locationId: containers.currentLocationId,
      locationName: locations.name,
      containerType: containers.containerType,
      equipmentType: containers.equipmentType,
      isLoaded: containers.isLoaded,
    })
    .from(containers)
    .leftJoin(locations, eq(locations.id, containers.currentLocationId))
    .where(and(
      eq(containers.companyId, companyId),
      isNull(containers.deletedAt),
      sql`${containers.activePoolState} <> 'INACTIVE'`,
      sql`${containers.numberNormalized} like ${needle}`,
    ))
    .limit(20)

  const units = await db
    .select({
      id: chassis.id,
      number: chassis.number,
      locationId: chassis.currentLocationId,
      locationName: locations.name,
    })
    .from(chassis)
    .leftJoin(locations, eq(locations.id, chassis.currentLocationId))
    .where(and(
      eq(chassis.companyId, companyId),
      isNull(chassis.deletedAt),
      sql`${chassis.numberNormalized} like ${needle}`,
    ))
    .limit(20)

  return [
    ...boxes.map(row => ({
      kind: 'CONTAINER' as const,
      id: row.id,
      number: row.number,
      locationId: row.locationId,
      locationName: row.locationName,
      containerType: row.containerType,
      equipmentType: row.equipmentType,
      isLoaded: row.isLoaded,
    })),
    ...units.map(row => ({
      kind: 'CHASSIS' as const,
      id: row.id,
      number: row.number,
      locationId: row.locationId,
      locationName: row.locationName,
      containerType: null,
      equipmentType: null,
      isLoaded: null,
    })),
  ]
}
