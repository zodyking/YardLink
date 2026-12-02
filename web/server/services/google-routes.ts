import {
  GOOGLE_ROUTES_FIELD_MASK,
  GOOGLE_ROUTES_URL,
  googleErrorMessage,
  parseGoogleRoute,
  pickStopovers,
  type CorridorReading,
  type LatLon,
} from '#shared/utils/traffic-corridors'

export class GoogleRoutesError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

/**
 * Live traffic time along a corridor's truck route, from the Google Maps
 * Routes API. One request per check, billed as "Compute Routes Pro"
 * (traffic-aware, up to 25 waypoints, headings) — never Enterprise: no
 * traffic-on-polyline, no tolls, no large-vehicle routing.
 *
 * The truck route from Valhalla is pinned with stopover waypoints, each with
 * its heading, so Google times the road a truck takes rather than a parkway a
 * car would. Each stretch between waypoints comes back as its own leg.
 */
export async function googleTrafficAlong(apiKey: string, line: LatLon[]): Promise<CorridorReading> {
  if (line.length < 2) throw new GoogleRoutesError('This corridor has no route yet.', 409)
  const stopovers = pickStopovers(line)
  const first = line[0]!
  const last = line[line.length - 1]!

  const waypoint = (lat: number, lon: number, heading?: number) => ({
    location: { latLng: { latitude: lat, longitude: lon }, ...(heading === undefined ? {} : { heading }) },
  })

  const body = {
    origin: waypoint(first[0], first[1]),
    destination: waypoint(last[0], last[1]),
    intermediates: stopovers.map(s => waypoint(s.latitude, s.longitude, s.heading)),
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_AWARE',
    computeAlternativeRoutes: false,
    routeModifiers: { avoidFerries: true },
    units: 'IMPERIAL',
  }

  let response: Response
  try {
    response = await fetch(GOOGLE_ROUTES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': GOOGLE_ROUTES_FIELD_MASK,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
  }
  catch {
    throw new GoogleRoutesError('Google Maps is not reachable right now.', 503)
  }

  const json = await response.json().catch(() => null)
  if (!response.ok) throw new GoogleRoutesError(googleErrorMessage(response.status, json), response.status)

  const boundaries = [0, ...stopovers.map(s => s.index), line.length - 1]
  const reading = parseGoogleRoute(json, boundaries)
  if (!reading) throw new GoogleRoutesError('Google found no drivable route along this corridor.', 502)
  return reading
}
