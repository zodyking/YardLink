import { describe, expect, it } from 'vitest'
import { engineRoutePoints, matchSensorsToRoute, sensorCorridorReading, sensorCoverage } from '../shared/utils/corridor-sensors'
import type { LatLon } from '../shared/utils/traffic-corridors'

// About 8.4 km heading east along latitude 40.70.
const route: LatLon[] = Array.from({ length: 201 }, (_, i) => [40.70, -74.10 + i * 0.0005])
const routeMeters = 200 * 0.0005 * 111_320 * Math.cos((40.7 * Math.PI) / 180)

describe('matchSensorsToRoute', () => {
  const matches = matchSensorsToRoute(route, [
    { id: '1', name: 'along', geometry: [[40.7002, -74.09], [40.7002, -74.07]] },
    { id: '2', name: 'other carriageway', geometry: [[40.7002, -74.07], [40.7002, -74.09]] },
    { id: '3', name: 'parallel street', geometry: [[40.72, -74.09], [40.72, -74.07]] },
    { id: '4', name: 'inside link 1', geometry: [[40.7001, -74.085], [40.7001, -74.075]] },
    { id: 'bad id!', name: 'bad', geometry: [[40.7002, -74.09], [40.7002, -74.07]] },
  ])

  it('keeps only links that follow the route the same way', () => {
    expect(matches.map(m => m.linkId)).toEqual(['1'])
  })

  it('matches a short corridor that runs inside a longer link', () => {
    // A 1.7 km corridor (one bridge span, say) on an 8.4 km link that runs past both ends.
    const short: LatLon[] = Array.from({ length: 21 }, (_, i) => [40.70, -74.06 + i * 0.001])
    const found = matchSensorsToRoute(short, [
      { id: 'long', name: 'long link', geometry: [[40.7001, -74.10], [40.7001, -74.00]] },
      { id: 'back', name: 'other way', geometry: [[40.7001, -74.00], [40.7001, -74.10]] },
      { id: 'cross', name: 'crossing road', geometry: [[40.68, -74.05], [40.72, -74.05]] },
    ])
    expect(found.map(m => m.linkId)).toEqual(['long'])
    expect(found[0]!.overlapMeters).toBeGreaterThan(1600)
  })

  it('measures coverage of the route', () => {
    expect(sensorCoverage(matches, routeMeters)).toBeCloseTo(0.2, 1)
  })

  it('times covered stretches from sensors and the rest at truck free flow', () => {
    const reading = sensorCorridorReading({
      routeMeters,
      truckFreeFlowSeconds: 600,
      matches,
      live: [{ id: '1', travel_time_seconds: 300, speed_mph: 12 }],
    })
    expect(reading?.travelTimeSeconds).toBe(780)
    expect(reading?.delaySeconds).toBe(180)
    expect(reading?.level).toBe(4)
    expect(reading?.coverage).toBeCloseTo(0.2, 1)
  })

  it('never reports a stretch faster than the truck could drive it', () => {
    const reading = sensorCorridorReading({ routeMeters, truckFreeFlowSeconds: 600, matches, live: [{ id: '1', travel_time_seconds: 10, speed_mph: 80 }] })
    expect(reading?.travelTimeSeconds).toBe(600)
    expect(reading?.delaySeconds).toBe(0)
  })

  it('gives no reading without a live sensor', () => {
    expect(sensorCorridorReading({ routeMeters, truckFreeFlowSeconds: 600, matches, live: [] })).toBeNull()
  })
})

describe('engineRoutePoints', () => {
  it('sends distinct points only, at most 200', () => {
    expect(engineRoutePoints([[1, 2], [1, 2], [1.000001, 2], [3, 4]])).toEqual([[1, 2], [3, 4]])
    expect(engineRoutePoints(route.concat(route.map(([a, b]) => [a + 0.01, b] as LatLon))).length).toBe(200)
  })
})
