import { describe, expect, it } from 'vitest'
import { countContainersByType } from '../shared/utils/domain'
import {
  autoSiteRadius,
  bboxAround,
  bearingDeg,
  haversineMeters,
  isUnitedStatesCountry,
  parseCoord,
  parsePin,
} from '../shared/utils/geo'

describe('parsePin', () => {
  it('accepts numeric strings and rejects 0,0 and blanks', () => {
    expect(parseCoord('26.1')).toBeCloseTo(26.1)
    expect(parsePin('26.115', '-80.172')).toEqual({ latitude: 26.115, longitude: -80.172 })
    expect(parsePin(0, 0)).toBeNull()
    expect(parsePin('', '-80.1')).toBeNull()
    expect(parsePin(null, -80.1)).toBeNull()
  })
})

describe('haversineMeters / bearingDeg', () => {
  it('measures a short north-south segment', () => {
    const metres = haversineMeters(26.10, -80.20, 26.101, -80.20)
    expect(metres).toBeGreaterThan(100)
    expect(metres).toBeLessThan(120)
    expect(bearingDeg(26.10, -80.20, 26.101, -80.20) % 360).toBeCloseTo(0, 0)
  })
})

describe('countContainersByType', () => {
  it('counts every brand including zeros', () => {
    const counts = countContainersByType([
      { containerType: 'KING_OCEAN' },
      { containerType: 'KING_OCEAN' },
      { containerType: 'CMA' },
    ])
    expect(counts).toEqual({ KING_OCEAN: 2, TROPICAL: 0, CMA: 1, ZIM: 0 })
  })
})

describe('isUnitedStatesCountry', () => {
  it('accepts US codes and names', () => {
    expect(isUnitedStatesCountry('US')).toBe(true)
    expect(isUnitedStatesCountry('us')).toBe(true)
    expect(isUnitedStatesCountry('USA')).toBe(true)
    expect(isUnitedStatesCountry('United States')).toBe(true)
    expect(isUnitedStatesCountry('United States of America')).toBe(true)
  })

  it('rejects other countries', () => {
    expect(isUnitedStatesCountry('NL')).toBe(false)
    expect(isUnitedStatesCountry('CA')).toBe(false)
    expect(isUnitedStatesCountry('Vietnam')).toBe(false)
    expect(isUnitedStatesCountry('')).toBe(false)
    expect(isUnitedStatesCountry(null)).toBe(false)
  })
})

describe('autoSiteRadius', () => {
  it('uses the usual size for each kind of site when there is no outline', () => {
    expect(autoSiteRadius('MARINE_TERMINAL')).toBe(600)
    expect(autoSiteRadius('RAIL_TERMINAL')).toBe(500)
    expect(autoSiteRadius('COMPANY_YARD')).toBe(220)
    expect(autoSiteRadius('CUSTOMER')).toBe(140)
  })

  it('reaches the far corner of an outline, a little past it', () => {
    const outline = bboxAround(40.7, -74.1, 400)
    const radius = autoSiteRadius('COMPANY_YARD', outline)
    expect(radius).toBeGreaterThan(400 * Math.SQRT2)
    expect(radius).toBeLessThan(400 * Math.SQRT2 * 1.3)
  })

  it('never shrinks below half the usual size for a tiny outline', () => {
    expect(autoSiteRadius('MARINE_TERMINAL', bboxAround(40.7, -74.1, 5))).toBe(300)
  })

  it('stays inside what the app allows', () => {
    expect(autoSiteRadius('CUSTOMER', bboxAround(40.7, -74.1, 20_000))).toBe(2000)
  })
})
