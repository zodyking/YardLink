import { describe, expect, it } from 'vitest'
import { bridgeOutlook, parseBridgeCrossingFeed } from '../shared/utils/bridge-crossings'

const entry = (facilityId: number, name: string, direction: string, minutes: number, modifier = '') => ({
  facilityId,
  facilityModifier: modifier,
  travelDirection: direction,
  crossingDisplayName: name,
  isCrossingClosed: false,
  routeTravelTime: minutes,
  routeTravelTimeHist: minutes,
  timeStamp: '2026-11-24T08:00:00Z',
})

describe('parseBridgeCrossingFeed', () => {
  it('keeps bridges and drops tunnels', () => {
    const lanes = parseBridgeCrossingFeed([
      entry(1, 'Bayonne Bridge', 'ToNJ', 2),
      entry(2, 'Holland Tunnel', 'ToNJ', 6),
      entry(3, 'Lincoln Tunnel', 'ToNY', 7),
      entry(4, 'Goethals Bridge', 'ToNY', 2),
    ])
    expect(lanes.map(lane => lane.crossingName)).toEqual(['Bayonne Bridge', 'Goethals Bridge'])
  })

  it('keeps only the George Washington Bridge upper level', () => {
    const lanes = parseBridgeCrossingFeed([
      entry(5, 'George Washington Bridge', 'ToNY', 6, 'Upper'),
      entry(5, 'George Washington Bridge', 'ToNY', 9, 'Lower'),
    ])
    expect(lanes.map(lane => lane.travelTimeMinutes)).toEqual([6])
  })
})

describe('parseBridgeCrossingFeed speeds', () => {
  it('reads speed, typical speed and the feed label', () => {
    const [lane] = parseBridgeCrossingFeed([{
      ...entry(5, 'George Washington Bridge', 'ToNY', 29, 'Upper'),
      routeSpeed: 11,
      routeSpeedHist: 8,
      infomationalText: 'LIGHT TRAFFIC',
    }])
    expect(lane).toMatchObject({ speedMph: 11, typicalSpeedMph: 8, statusText: 'LIGHT TRAFFIC' })
  })

  it('leaves speed empty when the feed sends none', () => {
    const [lane] = parseBridgeCrossingFeed([entry(4, 'Goethals Bridge', 'ToNY', 2)])
    expect(lane).toMatchObject({ speedMph: null, typicalSpeedMph: null, statusText: null })
  })
})

describe('bridgeOutlook', () => {
  // Friday 2026-12-04 08:10 New York (13:10 UTC).
  const now = new Date('2026-12-04T13:10:00Z')

  it('uses the same weekday and hour when there are enough readings', () => {
    const [first] = bridgeOutlook([{ dow: 5, hour: 9, minutes: 31.6, mph: 12.2, samples: 40 }], now, 1)
    expect(first).toEqual({ startsAt: '2026-12-04T14:00:00.000Z', minutes: 32, mph: 12, basis: 'WEEKDAY' })
  })

  it('falls back to the same hour on every day', () => {
    const [first] = bridgeOutlook([
      { dow: 5, hour: 9, minutes: 50, mph: null, samples: 2 },
      { dow: 2, hour: 9, minutes: 20, mph: 30, samples: 8 },
    ], now, 1)
    expect(first).toMatchObject({ minutes: 26, mph: 30, basis: 'ALL_DAYS' })
  })

  it('skips hours with no readings', () => {
    expect(bridgeOutlook([], now)).toEqual([])
  })
})
