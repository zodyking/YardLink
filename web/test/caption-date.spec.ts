import { describe, expect, it } from 'vitest'
import { captionDate } from '../server/services/document-caption'

const day = (d: string) => new Date(`${d}T15:00:00Z`)
const trip = { pickedUpAt: day('2026-12-16'), droppedOffAt: day('2026-12-17'), createdAt: day('2026-12-15') }

describe('captionDate', () => {
  it('shows the pickup date for paperwork scanned before the drop', () => {
    expect(captionDate(trip, day('2026-12-16'), 'BILL_OF_LADING')).toEqual({ label: 'Pickup Date', at: trip.pickedUpAt })
  })

  it('keeps the pickup date however much later it is retaken', () => {
    const live = { ...trip, droppedOffAt: null }
    expect(captionDate(live, day('2026-12-16'), 'BILL_OF_LADING').at).toEqual(trip.pickedUpAt)
  })

  it('shows the drop off date for paperwork scanned once the trip dropped', () => {
    expect(captionDate(trip, day('2026-12-18'), 'EIR')).toEqual({ label: 'Drop Off Date', at: trip.droppedOffAt })
  })

  it('treats a proof of delivery as drop-off paperwork, dated the scan until the drop is recorded', () => {
    expect(captionDate(trip, day('2026-12-16'), 'POD')).toEqual({ label: 'Drop Off Date', at: trip.droppedOffAt })
    expect(captionDate({ ...trip, droppedOffAt: null }, day('2026-12-16'), 'POD')).toEqual({ label: 'Drop Off Date', at: day('2026-12-16') })
  })

  it('falls back to when the trip was created before it is picked up', () => {
    expect(captionDate({ ...trip, pickedUpAt: null, droppedOffAt: null }, day('2026-12-15')).at).toEqual(trip.createdAt)
  })

  it('shows the scan date when there is no trip', () => {
    expect(captionDate(null, day('2026-12-18'))).toEqual({ label: 'Scan Date', at: day('2026-12-18') })
  })
})
