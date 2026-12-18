import { and, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm'
import { displayContainerNumber } from '#shared/utils/dispatch-cards'
import { chassis, containers, locations, trips } from '../database/schema'
import type { DbExecutor } from '../utils/db'
import type { DocScanCaptionField } from './docscan'
import { companyTimezone } from './tasks'

interface CaptionTrip {
  originLocationId: string | null
  destinationLocationId: string | null
  chassisId: string | null
  pickedUpAt: Date | null
  droppedOffAt: Date | null
  createdAt: Date
}

/**
 * Which date the band shows, and what it is. Paperwork belongs to the trip
 * leg it was scanned on, so the date is that leg's day rather than the day
 * the photo was taken (or retaken): a page scanned before the trip dropped
 * its load shows the Pickup Date, one scanned once it had dropped shows the
 * Drop Off Date. A proof of delivery is drop-off paperwork whenever it was
 * scanned. With no trip, the day it was scanned.
 */
export function captionDate(
  trip: Pick<CaptionTrip, 'pickedUpAt' | 'droppedOffAt' | 'createdAt'> | null | undefined,
  scannedAt: Date,
  category?: string,
): { label: string, at: Date } {
  if (!trip) return { label: 'Scan Date', at: scannedAt }
  const dropped = trip.droppedOffAt && trip.droppedOffAt.getTime() <= scannedAt.getTime()
  if (category === 'POD' || dropped) return { label: 'Drop Off Date', at: trip.droppedOffAt ?? scannedAt }
  return { label: 'Pickup Date', at: trip.pickedUpAt ?? trip.createdAt }
}

/** When a trip began, for telling which trip was under way at a moment. */
function startOf(trip: CaptionTrip): number {
  return (trip.pickedUpAt ?? trip.createdAt).getTime()
}

/**
 * What goes in the black band under a scanned document: container, chassis,
 * the date of the trip it was scanned on (`captionDate`, in company time)
 * and, when the move involves one, the customer.
 * Each is left out when it isn't known.
 */
export async function documentCaption(
  db: DbExecutor,
  companyId: string,
  subject: { tripId?: string, containerId?: string, chassisId?: string, at?: Date, category?: string },
): Promise<DocScanCaptionField[]> {
  let { containerId, chassisId } = subject
  const scannedAt = subject.at ?? new Date()
  const columns = {
    originLocationId: trips.originLocationId,
    destinationLocationId: trips.destinationLocationId,
    chassisId: trips.chassisId,
    pickedUpAt: trips.pickedUpAt,
    droppedOffAt: trips.droppedOffAt,
    createdAt: trips.createdAt,
  }

  // The trip the page was scanned on. A page filed on an earlier trip of the
  // same equipment (opened from an old trip card) belongs to the trip that
  // was under way when it was scanned; the equipment's trips also stand in
  // when the page names no trip.
  const [filed] = subject.tripId
    ? await db.select(columns).from(trips)
        .where(and(eq(trips.id, subject.tripId), eq(trips.companyId, companyId))).limit(1)
    : []
  const equipment = containerId ? eq(trips.containerId, containerId) : chassisId ? eq(trips.chassisId, chassisId) : null
  const [underWay] = equipment
    ? await db.select(columns).from(trips)
        .where(and(
          equipment,
          eq(trips.companyId, companyId),
          isNull(trips.cancelledAt),
          lte(sql`coalesce(${trips.pickedUpAt}, ${trips.createdAt})`, scannedAt),
        ))
        .orderBy(desc(sql`coalesce(${trips.pickedUpAt}, ${trips.createdAt})`)).limit(1)
    : []
  const trip = [filed, underWay]
    .filter((t): t is CaptionTrip => Boolean(t))
    .filter(t => startOf(t) <= scannedAt.getTime())
    .sort((a, b) => startOf(b) - startOf(a))[0] ?? filed
  chassisId ??= trip?.chassisId ?? undefined

  const [box] = containerId
    ? await db.select({ number: containers.number }).from(containers)
        .where(and(eq(containers.id, containerId), eq(containers.companyId, companyId))).limit(1)
    : []
  const [unit] = chassisId
    ? await db.select({ number: chassis.number }).from(chassis)
        .where(and(eq(chassis.id, chassisId), eq(chassis.companyId, companyId))).limit(1)
    : []

  let customer: string | null = null
  const stops = [trip?.destinationLocationId, trip?.originLocationId].filter((id): id is string => Boolean(id))
  if (stops.length) {
    const places = await db.select({ id: locations.id, name: locations.name, type: locations.type }).from(locations)
      .where(and(inArray(locations.id, stops), eq(locations.companyId, companyId)))
    // The drop-off's customer first: that's where a delivery's paperwork belongs.
    customer = stops.map(id => places.find(p => p.id === id)).find(p => p?.type === 'CUSTOMER')?.name ?? null
  }

  const when = captionDate(trip, scannedAt, subject.category)
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: await companyTimezone(db, companyId),
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
  }).format(when.at)

  const fields: DocScanCaptionField[] = []
  if (box?.number) fields.push({ label: 'Container', value: displayContainerNumber(box.number) })
  if (unit?.number) fields.push({ label: 'Chassis', value: unit.number.toUpperCase() })
  fields.push({ label: when.label, value: date })
  if (customer) fields.push({ label: 'Customer', value: customer })
  return fields
}
