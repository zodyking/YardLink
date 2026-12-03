/**
 * Corridor watches fed by the Yard Link Traffic Engine (NYC DOT speed
 * sensors): free, but sensors only cover some NYC roads.
 *
 * A corridor's truck route still comes from Valhalla. The sensors that lie
 * along it, in its direction of travel, are found here once (and again when
 * the route is rebuilt); each check then times the covered stretches from the
 * sensors and the rest at Valhalla's no-traffic truck speed.
 */
import { trafficLevelForRatio, type CorridorSegment, type LatLon, type TrafficLevel } from './traffic-corridors'

export interface SensorShape {
  id: string
  name: string
  geometry: LatLon[]
}

/** One sensor link that runs along the route, in the same direction. */
export interface SensorMatch {
  linkId: string
  name: string
  /** Route line indices the link covers. */
  startIndex: number
  endIndex: number
  /** Meters of route the link covers. */
  overlapMeters: number
  /** The link's own length, to scale its travel time to the overlap. */
  linkMeters: number
}

/** A link only partly along the route still counts if this much of the route runs on it. */
const PARTIAL_MIN_METERS = 400

/** Engine link IDs are limited to these characters. */
const LINK_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/

interface Projected { x: number, y: number }

function projector(lat0: number) {
  const kx = Math.cos((lat0 * Math.PI) / 180) * 111_320
  const ky = 110_540
  return (p: LatLon): Projected => ({ x: p[1] * kx, y: p[0] * ky })
}

function lineMeters(points: Projected[]): number {
  let total = 0
  for (let i = 1; i < points.length; i += 1) total += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y)
  return total
}

/** Extra points every `step` meters, so a two-point link is checked along its length. */
function densify(points: Projected[], step = 100): Projected[] {
  const out: Projected[] = []
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!
    const b = points[i + 1]!
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    const parts = Math.max(1, Math.ceil(len / step))
    for (let k = 0; k < parts; k += 1) out.push({ x: a.x + ((b.x - a.x) * k) / parts, y: a.y + ((b.y - a.y) * k) / parts })
  }
  if (points.length) out.push(points[points.length - 1]!)
  return out
}

/**
 * Sensor links that follow the route: at least 80% of the link within
 * `toleranceMeters` of the line (or, for a link longer than the route, at
 * least 400 m of the route on it), running the same way (which rules out the
 * other carriageway of a divided highway), covering at least 100 m. Where
 * links overlap each other, the longer one is kept.
 */
export function matchSensorsToRoute(route: LatLon[], sensors: SensorShape[], toleranceMeters = 60): SensorMatch[] {
  if (route.length < 2) return []
  const project = projector(route[0]![0])
  const line = route.map(project)
  const cumulative = [0]
  for (let i = 1; i < line.length; i += 1) cumulative.push(cumulative[i - 1]! + Math.hypot(line[i]!.x - line[i - 1]!.x, line[i]!.y - line[i - 1]!.y))

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const p of line) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y)
  }

  const indexAt = (along: number): number => {
    let lo = 0
    let hi = cumulative.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (cumulative[mid]! <= along) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  const candidates: SensorMatch[] = []
  for (const sensor of sensors) {
    if (!LINK_ID_RE.test(sensor.id) || sensor.geometry.length < 2) continue
    const shape = sensor.geometry.map(project)
    // Quick reject: nowhere near the route's box.
    if (shape.every(p => p.x < minX - toleranceMeters || p.x > maxX + toleranceMeters || p.y < minY - toleranceMeters || p.y > maxY + toleranceMeters)) continue

    const samples = densify(shape)
    const alongs: number[] = []
    let near = 0
    for (const p of samples) {
      let best = Infinity
      let bestAlong = 0
      for (let i = 0; i < line.length - 1; i += 1) {
        const a = line[i]!
        const b = line[i + 1]!
        const dx = b.x - a.x
        const dy = b.y - a.y
        const den = dx * dx + dy * dy
        const t = den ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / den)) : 0
        const d = Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y)
        if (d < best) {
          best = d
          bestAlong = cumulative[i]! + t * Math.sqrt(den)
        }
      }
      if (best <= toleranceMeters) {
        near += 1
        alongs.push(bestAlong)
      }
    }
    // Either most of the link follows the route, or the route runs along a
    // good stretch of a longer link (a short corridor inside a long sensor
    // link, such as one bridge span of a link that runs on past it).
    if (alongs.length < 2) continue
    const nearSpan = Math.max(...alongs) - Math.min(...alongs)
    if (near / samples.length < 0.8 && nearSpan < PARTIAL_MIN_METERS) continue

    // Same direction as the route: positions along it mostly increase.
    let forward = 0
    for (let i = 1; i < alongs.length; i += 1) if (alongs[i]! >= alongs[i - 1]! - 5) forward += 1
    if (alongs[alongs.length - 1]! <= alongs[0]! || forward / (alongs.length - 1) < 0.8) continue

    const start = Math.min(...alongs)
    const end = Math.max(...alongs)
    if (end - start < 100) continue
    candidates.push({
      linkId: sensor.id,
      name: sensor.name,
      startIndex: indexAt(start),
      endIndex: Math.max(indexAt(start) + 1, Math.min(line.length - 1, indexAt(end) + 1)),
      overlapMeters: Math.round(end - start),
      linkMeters: Math.max(1, Math.round(lineMeters(shape))),
    })
  }

  // Longest first; skip a link that mostly repeats one already taken.
  const kept: Array<SensorMatch & { a: number, b: number }> = []
  for (const c of candidates.sort((x, y) => y.overlapMeters - x.overlapMeters)) {
    const a = cumulative[c.startIndex]!
    const b = a + c.overlapMeters
    const shared = kept.reduce((sum, k) => sum + Math.max(0, Math.min(b, k.b) - Math.max(a, k.a)), 0)
    if (shared > 0.3 * c.overlapMeters) continue
    kept.push({ ...c, a, b })
  }
  return kept
    .sort((x, y) => x.a - y.a)
    .map(({ a: _a, b: _b, ...match }) => match)
}

/** Share of the route's length the matched links cover. */
export function sensorCoverage(matches: SensorMatch[], routeMeters: number): number {
  if (!(routeMeters > 0)) return 0
  const covered = matches.reduce((sum, m) => sum + m.overlapMeters, 0)
  return Math.min(1, Math.round((covered / routeMeters) * 1000) / 1000)
}

export interface LiveSensor {
  id: string
  travel_time_seconds: number | null
  speed_mph: number | null
}

export interface SensorCorridorReading {
  travelTimeSeconds: number
  staticSeconds: number
  truckEtaSeconds: number
  delaySeconds: number
  distanceMeters: number
  level: TrafficLevel
  segments: CorridorSegment[]
  /** Share of the route timed by a live sensor this check. */
  coverage: number
}

/**
 * One check from the engine's valid sensors: each covered stretch takes the
 * slower of the sensor's time (scaled to the overlap) and the truck's
 * no-traffic time; every other meter goes at the truck's no-traffic pace.
 * Null when no matched sensor has a valid reading.
 */
export function sensorCorridorReading(input: {
  routeMeters: number
  truckFreeFlowSeconds: number
  matches: SensorMatch[]
  live: LiveSensor[]
}): SensorCorridorReading | null {
  const { routeMeters, truckFreeFlowSeconds, matches } = input
  if (!(routeMeters > 0) || !(truckFreeFlowSeconds > 0)) return null
  const perMeter = truckFreeFlowSeconds / routeMeters
  const byId = new Map(input.live.map(s => [String(s.id), s]))

  const segments: CorridorSegment[] = []
  let coveredMeters = 0
  let coveredSeconds = 0
  let coveredFreeFlow = 0
  for (const match of matches) {
    const sensor = byId.get(match.linkId)
    const seconds = sensor?.travel_time_seconds
    if (!sensor || seconds == null || !(seconds > 0)) continue
    const freeFlow = match.overlapMeters * perMeter
    const sensorSeconds = seconds * Math.min(1, match.overlapMeters / match.linkMeters)
    const stretch = Math.max(sensorSeconds, freeFlow)
    coveredMeters += match.overlapMeters
    coveredSeconds += stretch
    coveredFreeFlow += freeFlow
    segments.push({
      startIndex: match.startIndex,
      endIndex: match.endIndex,
      level: trafficLevelForRatio(stretch, freeFlow),
      durationSeconds: Math.round(stretch),
      staticSeconds: Math.round(freeFlow),
    })
  }
  if (!segments.length) return null

  const uncovered = Math.max(0, routeMeters - coveredMeters) * perMeter
  const travel = Math.round(coveredSeconds + uncovered)
  return {
    travelTimeSeconds: travel,
    staticSeconds: Math.round(truckFreeFlowSeconds),
    truckEtaSeconds: travel,
    delaySeconds: Math.max(0, travel - Math.round(truckFreeFlowSeconds)),
    distanceMeters: Math.round(routeMeters),
    // Judged on the stretches the sensors see, so a jam isn't diluted by unmeasured road.
    level: trafficLevelForRatio(coveredSeconds, coveredFreeFlow),
    segments,
    coverage: Math.min(1, Math.round((coveredMeters / routeMeters) * 1000) / 1000),
  }
}

/** The route as the engine wants it: at most 200 distinct [lat, lon] points. */
export function engineRoutePoints(route: LatLon[], max = 200): Array<[number, number]> {
  const seen = new Set<string>()
  const distinct: Array<[number, number]> = []
  for (const [lat, lon] of route) {
    const p: [number, number] = [Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5]
    const key = `${p[0]},${p[1]}`
    if (seen.has(key)) continue
    seen.add(key)
    distinct.push(p)
  }
  if (distinct.length <= max) return distinct
  const out: Array<[number, number]> = []
  const step = (distinct.length - 1) / (max - 1)
  for (let i = 0; i < max; i += 1) out.push(distinct[Math.round(i * step)]!)
  return out
}
