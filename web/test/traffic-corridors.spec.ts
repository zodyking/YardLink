import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CORRIDOR_SCHEDULE,
  DEFAULT_TRUCK_PROFILE,
  allowedCorridorSources,
  autoCorridorIntervalMinutes,
  classifyTrafficTrend,
  decodePolyline6,
  effectiveCorridorIntervalMinutes,
  estimateMonthlyRequests,
  isWithinActiveHours,
  parseGoogleDuration,
  parseGoogleRoute,
  pickStopovers,
  trafficLevelForRatio,
  truckEtaSeconds,
  valhallaTruckCosting,
  type LatLon,
} from '../shared/utils/traffic-corridors'

const allWeek = DEFAULT_CORRIDOR_SCHEDULE
const weekdays = { ...DEFAULT_CORRIDOR_SCHEDULE, activeStartHour: 5, activeEndHour: 20, activeDays: [1, 2, 3, 4, 5] }

describe('free-tier interval', () => {
  it('keeps every count of corridors under 90% of the free allowance for a 31-day month', () => {
    for (const count of [1, 2, 3, 5, 8, 13, 20, 50]) {
      const interval = autoCorridorIntervalMinutes(count, allWeek)
      expect(estimateMonthlyRequests(count, interval, allWeek)).toBeLessThanOrEqual(4_500)
      expect(interval % 5).toBe(0)
    }
  })

  it('works out 10 minutes for one corridor checked around the clock', () => {
    expect(autoCorridorIntervalMinutes(1, allWeek)).toBe(10)
    expect(autoCorridorIntervalMinutes(3, allWeek)).toBe(30)
  })

  it('checks more often when checks only run in working hours', () => {
    expect(autoCorridorIntervalMinutes(3, weekdays)).toBe(15)
  })

  it('uses the admin interval in custom mode, within limits', () => {
    expect(effectiveCorridorIntervalMinutes(4, { ...allWeek, mode: 'CUSTOM', intervalMinutes: 15 })).toBe(15)
    expect(effectiveCorridorIntervalMinutes(4, { ...allWeek, mode: 'CUSTOM', intervalMinutes: 1 })).toBe(5)
  })
})

describe('active hours', () => {
  it('follows the company timezone and days', () => {
    // Wed 9:00 New York
    expect(isWithinActiveHours(new Date('2026-12-02T14:00:00Z'), weekdays, 'America/New_York')).toBe(true)
    // Wed 21:00 New York
    expect(isWithinActiveHours(new Date('2026-12-03T02:00:00Z'), weekdays, 'America/New_York')).toBe(false)
    // Sunday
    expect(isWithinActiveHours(new Date('2026-12-06T14:00:00Z'), weekdays, 'America/New_York')).toBe(false)
  })
})

describe('google response', () => {
  it('reads durations and colors each stretch', () => {
    const reading = parseGoogleRoute({
      routes: [{
        duration: '900s',
        staticDuration: '600s',
        distanceMeters: 22000,
        legs: [{ duration: '500s', staticDuration: '300s' }, { duration: '400s', staticDuration: '300s' }],
      }],
    }, [0, 100, 200])
    expect(reading?.delaySeconds).toBe(300)
    expect(reading?.level).toBe(3)
    expect(reading?.segments.map(s => [s.startIndex, s.endIndex, s.level])).toEqual([[0, 100, 3], [100, 200, 2]])
  })

  it('parses Google duration strings', () => {
    expect(parseGoogleDuration('123s')).toBe(123)
    expect(parseGoogleDuration('12.5s')).toBe(12.5)
    expect(parseGoogleDuration('x')).toBeNull()
  })

  it('grades traffic like the Google Maps layer', () => {
    expect(trafficLevelForRatio(100, 100)).toBe(1)
    expect(trafficLevelForRatio(130, 100)).toBe(2)
    expect(trafficLevelForRatio(160, 100)).toBe(3)
    expect(trafficLevelForRatio(200, 100)).toBe(4)
  })
})

describe('routes and trucks', () => {
  it('decodes Valhalla shapes', () => {
    expect(decodePolyline6('_izlhA~rlgdF_{geC~ywl@_kwzCn`{nI')[0]).toEqual([38.5, -120.2])
  })

  it('spaces stopovers by distance and skips short routes', () => {
    const line: LatLon[] = Array.from({ length: 201 }, (_, i) => [40.7 + i * 0.001, -74])
    const stops = pickStopovers(line)
    expect(stops.length).toBe(7)
    expect(stops.every(s => s.heading === 0)).toBe(true)
    expect(pickStopovers(line.slice(0, 5))).toEqual([])
  })

  it('converts the truck profile to Valhalla units', () => {
    const costing = valhallaTruckCosting(DEFAULT_TRUCK_PROFILE)
    expect(costing.height).toBeCloseTo(4.11, 2)
    expect(costing.weight).toBeCloseTo(36.29, 2)
    expect(costing.top_speed).toBe(105)
  })

  it('scales the truck time by live traffic, never below free flow', () => {
    expect(truckEtaSeconds(1000, { travelTimeSeconds: 900, staticSeconds: 600 })).toBe(1500)
    expect(truckEtaSeconds(1000, { travelTimeSeconds: 500, staticSeconds: 600 })).toBe(1000)
  })

  it('needs a few minutes of change to call a trend', () => {
    expect(classifyTrafficTrend(1200, 1100)).toBe('STEADY')
    expect(classifyTrafficTrend(1400, 1100)).toBe('WORSENING')
    expect(classifyTrafficTrend(900, 1100)).toBe('IMPROVING')
  })
})

describe('allowedCorridorSources', () => {
  it('lets each corridor pick when the company leaves it open', () => {
    expect(allowedCorridorSources('CHOOSE', true)).toEqual({ sensors: true, google: true })
    expect(allowedCorridorSources('CHOOSE', false)).toEqual({ sensors: true, google: false })
  })
  it('never offers Google under sensors only, even with a key', () => {
    expect(allowedCorridorSources('SENSORS', true)).toEqual({ sensors: true, google: false })
  })
  it('offers only Google under Google only, and only with a key', () => {
    expect(allowedCorridorSources('GOOGLE', true)).toEqual({ sensors: false, google: true })
    expect(allowedCorridorSources('GOOGLE', false)).toEqual({ sensors: false, google: false })
  })
})
