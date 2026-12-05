import { describe, expect, it } from 'vitest'

import {
  availableDefectActions,
  catalogDefectCount,
  catalogItemCount,
  findInspectionItem,
  formatMaintenanceText,
  formatReportNumber,
  INSPECTION_CATALOG,
  nextDefectStatus,
  POSITION_SETS,
  positionAllowed,
  ticketStatus,
  worstSeverity,
} from '../shared/utils/maintenance'

describe('inspection catalog', () => {
  it('gives every item a unique id under its own zone', () => {
    const seen = new Set<string>()
    for (const zone of INSPECTION_CATALOG) {
      for (const item of zone.items) {
        expect(item.id.startsWith(`${zone.id}.`)).toBe(true)
        expect(seen.has(item.id)).toBe(false)
        seen.add(item.id)
      }
    }
    expect(seen.size).toBe(catalogItemCount())
  })

  it('has preset defects on every item, none repeated within an item', () => {
    for (const zone of INSPECTION_CATALOG) {
      for (const item of zone.items) {
        expect(item.defects.length).toBeGreaterThan(0)
        const labels = item.defects.map(d => d.label)
        expect(new Set(labels).size).toBe(labels.length)
        if (item.positions) expect(POSITION_SETS[item.positions]).toBeDefined()
      }
    }
  })

  it('covers every part 396.11 names for the driver report', () => {
    const ids = new Set(INSPECTION_CATALOG.flatMap(z => z.items.map(i => i.id)))
    for (const required of [
      't_interior.service_brakes', 't_coupling.glad_hands', 't_interior.parking_brake',
      't_steer.linkage', 't_front.headlamps', 'c_rear.brake_lamps', 't_steer.tires',
      't_interior.horn', 't_cab.wipers', 't_cab.mirrors', 't_coupling.locking_jaws',
      't_steer.rims', 'c_axles.rims', 't_interior.emergency_kit', 'c_frame.twist_locks',
    ]) {
      expect(ids.has(required)).toBe(true)
    }
    expect(catalogItemCount()).toBeGreaterThan(120)
    expect(catalogDefectCount()).toBeGreaterThan(700)
  })

  it('only accepts positions from the item\'s own set', () => {
    const tires = findInspectionItem('t_steer.tires')!.item
    expect(positionAllowed(tires, 'Left steer')).toBe(true)
    expect(positionAllowed(tires, 'Drive 1 left outer')).toBe(false)
    expect(positionAllowed(tires, null)).toBe(true)
    const horn = findInspectionItem('t_interior.horn')!.item
    expect(positionAllowed(horn, 'Left')).toBe(false)
  })
})

describe('defect lifecycle', () => {
  it('moves through shop, repair and the driver\'s check', () => {
    expect(nextDefectStatus('OPEN', 'START_REPAIR')).toBe('IN_REPAIR')
    expect(nextDefectStatus('IN_REPAIR', 'MARK_REPAIRED')).toBe('REPAIRED')
    expect(nextDefectStatus('OPEN', 'MARK_REPAIRED')).toBe('REPAIRED')
    expect(nextDefectStatus('REPAIRED', 'VERIFY')).toBe('VERIFIED')
    expect(nextDefectStatus('REPAIRED', 'REOPEN')).toBe('OPEN')
    expect(nextDefectStatus('VERIFIED', 'REOPEN')).toBe('OPEN')
  })

  it('refuses steps out of order', () => {
    expect(nextDefectStatus('OPEN', 'VERIFY')).toBeNull()
    expect(nextDefectStatus('OPEN', 'REOPEN')).toBeNull()
    expect(nextDefectStatus('VERIFIED', 'MARK_REPAIRED')).toBeNull()
    expect(nextDefectStatus('REPAIRED', 'START_REPAIR')).toBeNull()
  })

  it('leads with the driver\'s check once a repair is in', () => {
    expect(availableDefectActions('REPAIRED')).toEqual(['VERIFY', 'REOPEN', 'NOTE'])
    expect(availableDefectActions('OPEN')).toEqual(['MARK_REPAIRED', 'START_REPAIR', 'NOTE'])
  })

  it('rolls defect statuses up into the ticket', () => {
    expect(ticketStatus([])).toBe('NO_DEFECTS')
    expect(ticketStatus(['VERIFIED', 'OPEN'])).toBe('OPEN')
    expect(ticketStatus(['IN_REPAIR', 'REPAIRED'])).toBe('IN_REPAIR')
    expect(ticketStatus(['REPAIRED', 'VERIFIED'])).toBe('AWAITING_CHECK')
    expect(ticketStatus(['VERIFIED', 'VERIFIED'])).toBe('CLOSED')
  })

  it('picks the worst severity', () => {
    expect(worstSeverity(['MINOR', 'OOS', 'MAJOR'])).toBe('OOS')
    expect(worstSeverity([])).toBeNull()
  })

  it('numbers tickets', () => {
    expect(formatReportNumber(12)).toBe('MR-00012')
  })
})

describe('text export', () => {
  it('writes the ticket for a text message', () => {
    const text = formatMaintenanceText({
      number: 'MR-00012',
      inspectionType: 'PRE_TRIP',
      inspectedAt: '2026-12-05T13:07:00.000Z',
      companyName: 'Acme Drayage',
      driverName: 'Sam Rivera',
      tractorNumber: '418',
      chassisNumber: 'TRAC 123456',
      containerNumber: null,
      odometer: 412345,
      location: 'Port Newark',
      status: 'AWAITING_CHECK',
      safeToOperate: false,
      notes: null,
      defects: [{
        number: 1,
        zoneLabel: 'Steer Axle & Steering',
        itemLabel: 'Steer tires',
        position: 'Left steer',
        defect: 'Tread depth below 4/32"',
        severity: 'OOS',
        status: 'REPAIRED',
        notes: 'Cord showing on the inside shoulder',
        photoCount: 2,
      }],
      updates: [
        { at: '2026-12-05T13:07:00.000Z', actorName: 'Sam Rivera', defectNumber: 1, action: 'REPORTED', note: null },
        { at: '2026-12-05T15:30:00.000Z', actorName: 'Shop', defectNumber: 1, action: 'MARK_REPAIRED', note: 'New steer tire' },
      ],
    }, 'America/New_York')

    expect(text).toContain('Maintenance Ticket MR-00012')
    expect(text).toContain('Pre-trip inspection · Dec 5, 2026, 8:07 AM EST')
    expect(text).toContain('Tractor 418 · Chassis TRAC 123456')
    expect(text).toContain('Odometer: 412,345 mi')
    expect(text).toContain('⛔ Steer Axle & Steering: Steer tires · Left steer')
    expect(text).toContain('(1 out of service)')
    expect(text).toContain('NOT safe to operate')
    expect(text).toContain('Repaired #1: New steer tire')
    expect(text).not.toContain('REPORTED')
  })
})
