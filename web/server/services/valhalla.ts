import {
  decodePolyline6,
  thinLine,
  valhallaTruckCosting,
  type CorridorPlace,
  type LatLon,
  type TruckProfile,
} from '#shared/utils/traffic-corridors'

/**
 * Self-hosted Valhalla (the `valhalla` service in docker-compose.yml). Builds
 * truck routes from the company's truck profile. It costs nothing to call,
 * so previews and rebuilds always come here, never to Google.
 */
export class ValhallaError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export interface TruckRoute {
  geometry: LatLon[]
  lengthMeters: number
  /** Truck time with no traffic. */
  durationSeconds: number
  /** Valhalla's notes, e.g. a restriction it had to work around. */
  warnings: string[]
}

export function useValhalla(baseUrl: string) {
  const base = baseUrl.replace(/\/+$/, '')

  async function healthCheck(): Promise<{ healthy: boolean, message: string }> {
    try {
      const response = await fetch(`${base}/status`, { signal: AbortSignal.timeout(4_000) })
      if (!response.ok) return { healthy: false, message: `Valhalla at ${base} responded ${response.status}. It may still be building its map tiles.` }
      const body = await response.json().catch(() => ({})) as { version?: string }
      return { healthy: true, message: `Running${body.version ? ` version ${body.version}` : ''} at ${base}.` }
    }
    catch {
      return { healthy: false, message: `Can't reach Valhalla at ${base}. The first start builds map tiles and can take a while.` }
    }
  }

  /**
   * One truck route through origin, any via points, and destination. With
   * `direct`, the route is the plain shortest drivable path between the
   * stops, with no truck limits or route preferences: a corridor watches the
   * traffic on the road between its stops, so it must follow that road, not
   * a detour built around the truck's size or a preferred route.
   */
  async function truckRoute(places: CorridorPlace[], profile: TruckProfile, options: { direct?: boolean } = {}): Promise<TruckRoute> {
    const body = {
      locations: places.map((place, i) => ({
        lat: place.latitude,
        lon: place.longitude,
        type: i === 0 || i === places.length - 1 ? 'break' : 'through',
      })),
      ...(options.direct
        ? { costing: 'auto', costing_options: { auto: { shortest: true } } }
        : { costing: 'truck', costing_options: { truck: valhallaTruckCosting(profile) } }),
      units: 'kilometers',
      directions_type: 'none',
    }

    let response: Response
    try {
      response = await fetch(`${base}/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      })
    }
    catch {
      throw new ValhallaError('Truck routing (Valhalla) is not reachable right now.', 503)
    }

    const json = await response.json().catch(() => null) as {
      trip?: {
        summary?: { length?: number, time?: number }
        legs?: Array<{ shape?: string }>
        warnings?: Array<{ description?: string }>
      }
      error?: string
      error_code?: number
    } | null

    if (!response.ok || !json?.trip) {
      const message = json?.error ?? `Valhalla responded ${response.status}`
      throw new ValhallaError(
        /no path|no route|cannot be found/i.test(message)
          ? 'No truck route fits between those points with the current truck profile (height, weight or length may rule it out).'
          : `Truck routing: ${message}`,
        response.ok ? 502 : response.status,
      )
    }

    const line: LatLon[] = []
    for (const leg of json.trip.legs ?? []) {
      const points = decodePolyline6(leg.shape ?? '')
      // Each leg starts where the last one ended.
      line.push(...(line.length ? points.slice(1) : points))
    }
    if (line.length < 2) throw new ValhallaError('Valhalla sent an empty route.', 502)

    return {
      geometry: thinLine(line),
      lengthMeters: Math.round((json.trip.summary?.length ?? 0) * 1000),
      durationSeconds: Math.round(json.trip.summary?.time ?? 0),
      warnings: (json.trip.warnings ?? []).map(w => w.description ?? '').filter(Boolean),
    }
  }

  return { healthCheck, truckRoute }
}
