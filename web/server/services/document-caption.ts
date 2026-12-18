import { and, desc, eq, inArray } from 'drizzle-orm'
import { displayContainerNumber } from '#shared/utils/dispatch-cards'
import { chassis, containers, locations, trips } from '../database/schema'
import type { DbExecutor } from '../utils/db'
import type { DocScanCaptionField } from './docscan'
import { companyTimezone } from './tasks'

/**
 * What goes in the black band under a scanned document: container, chassis,
 * the trip's date (company time — the day of the trip the paperwork belongs
 * to, even when it's photographed weeks later; the capture date only when
 * there is no trip) and, when the move involves one, the customer.
 * Each is left out when it isn't known.
 */
export async function documentCaption(
  db: DbExecutor,
  companyId: string,
  subject: { tripId?: string, containerId?: string, chassisId?: string, at?: Date },
): Promise<DocScanCaptionField[]> {
  let { containerId, chassisId } = subject

  // The trip names the customer; without one, the container's latest trip does.
  const [trip] = subject.tripId
    ? await db.select({ originLocationId: trips.originLocationId, destinationLocationId: trips.destinationLocationId, chassisId: trips.chassisId, pickedUpAt: trips.pickedUpAt, createdAt: trips.createdAt })
        .from(trips).where(and(eq(trips.id, subject.tripId), eq(trips.companyId, companyId))).limit(1)
    : containerId
      ? await db.select({ originLocationId: trips.originLocationId, destinationLocationId: trips.destinationLocationId, chassisId: trips.chassisId, pickedUpAt: trips.pickedUpAt, createdAt: trips.createdAt })
          .from(trips).where(and(eq(trips.containerId, containerId), eq(trips.companyId, companyId)))
          .orderBy(desc(trips.createdAt)).limit(1)
      : []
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

  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: await companyTimezone(db, companyId),
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
  }).format(trip ? (trip.pickedUpAt ?? trip.createdAt) : (subject.at ?? new Date()))

  const fields: DocScanCaptionField[] = []
  if (box?.number) fields.push({ label: 'Container', value: displayContainerNumber(box.number) })
  if (unit?.number) fields.push({ label: 'Chassis', value: unit.number.toUpperCase() })
  fields.push({ label: 'Date', value: date })
  if (customer) fields.push({ label: 'Customer', value: customer })
  return fields
}
