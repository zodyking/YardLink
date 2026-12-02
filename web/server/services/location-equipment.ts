import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { Database, DbExecutor } from '../utils/db'
import { chassis, containerEvents, containers, locations } from '../database/schema'
import { occupancyFromEvents, type Occupancy } from '#shared/utils/occupancy'
import type { EventType, LocationType } from '#shared/utils/domain'

/** Same on-site box list as the location equipment page. No load/empty filter. */
export async function listOnSiteContainers(
  db: Database | DbExecutor,
  companyId: string,
  locationIds: string[],
) {
  if (!locationIds.length) return []

  const items = await db
    .select({
      id: containers.id,
      number: containers.number,
      numberNormalized: containers.numberNormalized,
      equipmentType: containers.equipmentType,
      containerType: containers.containerType,
      isLoaded: containers.isLoaded,
      containerStatus: containers.containerStatus,
      sealNumber: containers.sealNumber,
      doNotMove: containers.doNotMove,
      currentChassisId: sql<string | null>`coalesce(${containers.currentChassisId}, ${chassis.id})`,
      chassisNumber: chassis.number,
    })
    .from(containers)
    // The box's own chassis link, or a chassis that says it carries the box
    // when the box lost its side of the link.
    .leftJoin(chassis, or(
      eq(chassis.id, containers.currentChassisId),
      and(
        isNull(containers.currentChassisId),
        eq(chassis.currentContainerId, containers.id),
        isNull(chassis.deletedAt),
      ),
    ))
    .where(and(
      eq(containers.companyId, companyId),
      inArray(containers.currentLocationId, locationIds),
      isNull(containers.deletedAt),
      sql`${containers.activePoolState} <> 'INACTIVE'`,
    ))
    .orderBy(containers.numberNormalized)

  const mapped = items

  const occupancy = await occupancyByContainerIds(db, companyId, mapped.map(item => item.id))
  const flags = new Map(items.map(item => [item.id, Boolean(item.doNotMove)]))
  return mapped
    .map(item => ({
      ...item,
      occupancy: occupancy.get(item.id) ?? null,
      doNotMove: flags.get(item.id) ?? false,
    }))
    .sort((a, b) => {
      const aDays = a.occupancy?.daysOld
      const bDays = b.occupancy?.daysOld
      if (aDays != null && bDays != null && aDays !== bDays) return bDays - aDays
      if (aDays != null && bDays == null) return -1
      if (aDays == null && bDays != null) return 1
      return (a.numberNormalized ?? a.number).localeCompare(b.numberNormalized ?? b.number)
    })
}

async function occupancyByContainerIds(
  db: Database | DbExecutor,
  companyId: string,
  containerIds: string[],
): Promise<Map<string, Occupancy>> {
  const result = new Map<string, Occupancy>()
  if (!containerIds.length) return result

  const rows = await db
    .select({
      containerId: containerEvents.containerId,
      eventType: containerEvents.eventType,
      occurredAt: containerEvents.occurredAt,
      locationType: locations.type,
    })
    .from(containerEvents)
    .leftJoin(locations, eq(locations.id, containerEvents.locationId))
    .where(and(
      eq(containerEvents.companyId, companyId),
      inArray(containerEvents.containerId, containerIds),
      inArray(containerEvents.eventType, ['PICKUP_CONFIRMED', 'DROPOFF_CONFIRMED']),
    ))

  const byContainer = new Map<string, Array<{
    eventType: EventType
    occurredAt: Date
    locationType: LocationType | null
  }>>()

  for (const row of rows) {
    if (!row.containerId) continue
    const list = byContainer.get(row.containerId) ?? []
    list.push({
      eventType: row.eventType as EventType,
      occurredAt: row.occurredAt,
      locationType: (row.locationType ?? null) as LocationType | null,
    })
    byContainer.set(row.containerId, list)
  }

  for (const [id, events] of byContainer) {
    const occupancy = occupancyFromEvents(events)
    if (occupancy) result.set(id, occupancy)
  }

  return result
}

export async function listOnSiteChassis(
  db: Database | DbExecutor,
  companyId: string,
  locationIds: string[],
) {
  if (!locationIds.length) return []
  return db
    .select({
      id: chassis.id,
      number: chassis.number,
      provider: chassis.provider,
      sizeCompatibility: chassis.sizeCompatibility,
      status: chassis.status,
    })
    .from(chassis)
    .where(and(
      eq(chassis.companyId, companyId),
      inArray(chassis.currentLocationId, locationIds),
      isNull(chassis.deletedAt),
      eq(chassis.outOfService, false),
      isNull(chassis.currentContainerId),
    ))
    .orderBy(chassis.numberNormalized)
}
