import { aliasedTable, and, desc, eq, inArray, ne } from 'drizzle-orm'
import { z } from 'zod'
import { chassis, containers, locations, tripGaps, trips } from '../../database/schema'
import { requireAuth } from '../../utils/session'
import { reconcileSwapPairings } from '../../services/movements'
import { chassisNumbersFromEvents } from '../../utils/trip-chassis'
import { TRIP_STATUSES } from '#shared/utils/domain'
import type { GapResolution } from '#shared/utils/trip-gaps'
import { applyBareChassisNumbers } from '#shared/utils/trip-title'
import { calendarDateInZone } from '#shared/utils/sms-task'
import { dayStarts } from '../../services/day-starts'
import { companyTimezone } from '../../services/tasks'

const querySchema = z.object({
  status: z.enum(TRIP_STATUSES).optional(),
  /** Drivers default to their own movements; admins may widen the scope. */
  scope: z.enum(['mine', 'company']).default('mine'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const query = readValidatedQuery(event, querySchema)
  const db = useDb()

  const origin = aliasedTable(locations, 'origin_location')
  const destination = aliasedTable(locations, 'destination_location')

  const filters = [eq(trips.companyId, auth.companyId)]

  if (query.scope === 'mine' || auth.role !== 'ADMIN') {
    if (!auth.driverId) return { items: [] }
    filters.push(eq(trips.driverId, auth.driverId))
  }
  if (query.status) {
    filters.push(inArray(trips.status, [query.status]))
  }
  else {
    filters.push(ne(trips.status, 'CANCELLED'))
  }

  // Self-heal before listing: a swap tag that was only ever based on which
  // button got tapped, not on whether the two halves actually happened at
  // the same visit, gets cleared here the moment both sides are done and
  // the timing shows they weren't together. This runs on every list load so
  // existing mislabeled history corrects itself without a manual fix.
  const reconcileScope = query.scope === 'mine' || auth.role !== 'ADMIN' ? (auth.driverId ?? null) : null
  await reconcileSwapPairings(db, auth.companyId, reconcileScope)

  const items = await db
    .select({
      id: trips.id,
      reference: trips.reference,
      status: trips.status,
      isLoaded: trips.isLoaded,
      createdAt: trips.createdAt,
      pickedUpAt: trips.pickedUpAt,
      droppedOffAt: trips.droppedOffAt,
      completedAt: trips.completedAt,
      containerNumber: containers.number,
      containerType: containers.containerType,
      chassisNumber: chassis.number,
      kind: trips.kind,
      swapPairTripId: trips.swapPairTripId,
      originLocationId: trips.originLocationId,
      destinationLocationId: trips.destinationLocationId,
      originName: origin.name,
      destinationName: destination.name,
    })
    .from(trips)
    .leftJoin(containers, eq(containers.id, trips.containerId))
    .leftJoin(chassis, eq(chassis.id, trips.chassisId))
    .leftJoin(origin, eq(origin.id, trips.originLocationId))
    .leftJoin(destination, eq(destination.id, trips.destinationLocationId))
    .where(and(...filters))
    .orderBy(desc(trips.createdAt))
    .limit(query.limit)

  const tripIds = items.map(item => item.id)
  const missingChassisIds = items
    .filter(item => item.kind === 'BARE_CHASSIS' && !item.chassisNumber)
    .map(item => item.id)
  const recoveredChassis = missingChassisIds.length
    ? await chassisNumbersFromEvents(db, auth.companyId, missingChassisIds)
    : new Map<string, string>()
  const listed = applyBareChassisNumbers(items, recoveredChassis)

  const gapResolutions = tripIds.length
    ? await db
        .select({
          priorTripId: tripGaps.priorTripId,
          nextTripId: tripGaps.nextTripId,
          resolution: tripGaps.resolution,
        })
        .from(tripGaps)
        .where(and(
          eq(tripGaps.companyId, auth.companyId),
          inArray(tripGaps.nextTripId, tripIds),
        ))
    : []

  // Each trip's company calendar day, and where the driver said each day
  // started, so the list chains a new day from its start, not from the
  // last drop-off of the day before.
  const timeZone = await companyTimezone(db, auth.companyId)
  const dated = listed.map(item => ({ ...item, serviceDay: calendarDateInZone(item.pickedUpAt ?? item.createdAt, timeZone) }))
  const days = [...new Set(dated.map(item => item.serviceDay))]
  const starts = query.scope === 'mine' && auth.driverId
    ? await dayStarts(db, auth.companyId, auth.driverId, days)
    : []

  return {
    items: dated,
    dayStarts: starts,
    gapResolutions: gapResolutions.map(row => ({
      priorTripId: row.priorTripId,
      nextTripId: row.nextTripId,
      resolution: (row.resolution === 'BOBTAIL' ? 'BOBTAIL' : 'MISSING') as GapResolution,
    })),
  }
})
