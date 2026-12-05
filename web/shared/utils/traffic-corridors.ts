/**
 * Corridor watches: a route the company picks (origin → destination, with
 * optional via points), checked for live traffic on a timer, the same way
 * Bridge Crossing Times checks the Port Authority.
 *
 * Two services do the work:
 *
 * - Valhalla (self-hosted, free) builds the route with the company's truck
 *   profile — height, width, length, weight, top speed, hazmat — so the line
 *   on the map is a road a truck can legally use. Previews and rebuilds only
 *   ever touch Valhalla.
 * - Google Maps Routes API gives the live, traffic-aware drive time along that
 *   exact line: the route is pinned with stopover waypoints (each with a
 *   heading so it snaps to the right side of a divided highway), and each leg
 *   between waypoints comes back with its own live and no-traffic time, which
 *   colors that stretch of the map.
 *
 * Cost: a traffic-aware Compute Routes request is billed as "Compute Routes
 * Pro", which has 5,000 free requests a month. Traffic on polylines and large
 * vehicle routing would bill as Enterprise (1,000 free), so neither is used —
 * Valhalla handles the truck part instead. The check interval is worked out
 * from the free allowance (see `autoCorridorIntervalMinutes`).
 */

export const GOOGLE_ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes'

/** Fields asked of Google. Anything more (tolls, traffic on polyline) would move the request to a pricier SKU. */
export const GOOGLE_ROUTES_FIELD_MASK = 'routes.duration,routes.staticDuration,routes.distanceMeters,routes.legs.duration,routes.legs.staticDuration,routes.legs.distanceMeters'

/** Google's monthly free allowance for Compute Routes Pro (traffic-aware) requests. */
export const GOOGLE_ROUTES_PRO_FREE_MONTHLY = 5_000

/** Share of the allowance the scheduled checks may use; the rest covers first checks of new corridors and slack. */
export const CORRIDOR_BUDGET_SHARE = 0.9

/** Billing months run up to 31 days; the math always plans for the longest one. */
export const DAYS_PER_BILLING_MONTH = 31

export const CORRIDOR_MIN_INTERVAL_MINUTES = 5
export const CORRIDOR_MAX_INTERVAL_MINUTES = 24 * 60

/** How often the background poll wakes to see which corridors are due. */
export const CORRIDOR_TICK_MS = 60 * 1000

/** About five weeks: enough for hour-of-week "usual" times and the 7-day chart. */
export const CORRIDOR_RETENTION_MS = 35 * 24 * 60 * 60 * 1000

export const CORRIDOR_MAX_PER_COMPANY = 50
export const CORRIDOR_MAX_VIA = 5

/** Google allows 25 intermediate waypoints; stopovers beyond this add nothing for a corridor. */
export const CORRIDOR_MAX_STOPOVERS = 20

/** About one waypoint every this many meters, so long corridors are pinned more firmly and colored in more stretches. */
export const CORRIDOR_STOPOVER_SPACING_M = 3_000

export const CORRIDOR_TREND_THRESHOLD_MINUTES = 3
export const CORRIDOR_TREND_WINDOW_MS = 30 * 60 * 1000

export const CORRIDOR_MAX_GEOMETRY_POINTS = 600

export type TrafficTrend = 'IMPROVING' | 'WORSENING' | 'STEADY'

/** Google Maps' own traffic scale and colors: 1 free flow · 2 slow · 3 moderate · 4 heavy. */
export type TrafficLevel = 1 | 2 | 3 | 4

export const TRAFFIC_LEVELS: Record<TrafficLevel, { label: string, color: string }> = {
  1: { label: 'Free Flow', color: '#2DB82D' },
  2: { label: 'Slow Traffic', color: '#FF8C00' },
  3: { label: 'Moderate Congestion', color: '#FF4500' },
  4: { label: 'Heavy Congestion', color: '#CC0000' },
}

/** [latitude, longitude] */
export type LatLon = [number, number]

export interface CorridorPlace {
  label: string
  latitude: number
  longitude: number
}

/** One stretch between two waypoints, as indices into the corridor's line. */
export interface CorridorSegment {
  startIndex: number
  endIndex: number
  level: TrafficLevel
  durationSeconds: number
  staticSeconds: number
}

/** One Google check. */
export interface CorridorReading {
  travelTimeSeconds: number
  staticSeconds: number
  delaySeconds: number
  distanceMeters: number
  level: TrafficLevel
  segments: CorridorSegment[]
}

/* ------------------------------------------------------------
   Truck profile (Valhalla costing)
   ------------------------------------------------------------ */

/** How much to lean toward or away from a kind of road. Maps to Valhalla's 0–1 factors. */
export type RoadPreference = 'AVOID' | 'NEUTRAL' | 'PREFER'

/** Entered in US units under Settings; converted to Valhalla's metric options on each request. */
export interface TruckProfile {
  heightFt: number
  widthFt: number
  lengthFt: number
  weightLbs: number
  axleLoadLbs: number
  axleCount: number
  hazmat: boolean
  topSpeedMph: number
  highways: RoadPreference
  tolls: RoadPreference
  /** Designated truck routes (NYC's truck route network, for one). */
  truckRoutes: RoadPreference
  avoidUnpaved: boolean
  avoidFerries: boolean
}

/** A loaded 53' or 40' chassis on a five-axle tractor at the federal limits. */
export const DEFAULT_TRUCK_PROFILE: TruckProfile = {
  heightFt: 13.5,
  widthFt: 8.5,
  lengthFt: 70,
  weightLbs: 80_000,
  axleLoadLbs: 34_000,
  axleCount: 5,
  hazmat: false,
  topSpeedMph: 65,
  highways: 'PREFER',
  tolls: 'NEUTRAL',
  truckRoutes: 'PREFER',
  avoidUnpaved: true,
  avoidFerries: true,
}

const FT_TO_M = 0.3048
const LB_TO_T = 0.00045359237
const MPH_TO_KMH = 1.609344

function preferenceFactor(value: RoadPreference): number {
  return value === 'AVOID' ? 0 : value === 'PREFER' ? 1 : 0.5
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function round(value: number, places: number): number {
  const f = 10 ** places
  return Math.round(value * f) / f
}

/** Valhalla `costing_options.truck` for the profile. */
export function valhallaTruckCosting(profile: TruckProfile): Record<string, number | boolean> {
  return {
    height: round(profile.heightFt * FT_TO_M, 2),
    width: round(profile.widthFt * FT_TO_M, 2),
    length: round(profile.lengthFt * FT_TO_M, 2),
    weight: round(profile.weightLbs * LB_TO_T, 2),
    axle_load: round(profile.axleLoadLbs * LB_TO_T, 2),
    axle_count: Math.round(profile.axleCount),
    hazmat: profile.hazmat,
    top_speed: Math.round(clamp(profile.topSpeedMph * MPH_TO_KMH, 10, 252)),
    use_highways: preferenceFactor(profile.highways),
    use_tolls: preferenceFactor(profile.tolls),
    use_truck_route: preferenceFactor(profile.truckRoutes),
    exclude_unpaved: profile.avoidUnpaved,
    use_ferry: profile.avoidFerries ? 0 : 0.5,
  }
}

/**
 * Short fingerprint of a profile: a corridor built with a different one is
 * rebuilt (by Valhalla, for free) on its next check. `direct` marks routes
 * built as the plain shortest path, so corridors saved before that are rebuilt once.
 */
export function truckProfileKey(profile: TruckProfile): string {
  return JSON.stringify({ ...valhallaTruckCosting(profile), direct: 'auto' })
}

/* ------------------------------------------------------------
   Check schedule and free-tier math
   ------------------------------------------------------------ */

export interface CorridorSchedule {
  /** 'AUTO' works the interval out from the free allowance; 'CUSTOM' uses `intervalMinutes`. */
  mode: 'AUTO' | 'CUSTOM'
  intervalMinutes: number
  /** Checks only run from this hour up to (not including) `activeEndHour`, company time. 0 and 24 = all day. */
  activeStartHour: number
  activeEndHour: number
  /** 0 Sunday … 6 Saturday. */
  activeDays: number[]
  /** Google's free monthly allowance, editable in case Google changes it. */
  monthlyFreeRequests: number
}

export const DEFAULT_CORRIDOR_SCHEDULE: CorridorSchedule = {
  mode: 'AUTO',
  intervalMinutes: 15,
  activeStartHour: 0,
  activeEndHour: 24,
  activeDays: [0, 1, 2, 3, 4, 5, 6],
  monthlyFreeRequests: GOOGLE_ROUTES_PRO_FREE_MONTHLY,
}

export function activeHoursPerDay(schedule: Pick<CorridorSchedule, 'activeStartHour' | 'activeEndHour'>): number {
  const start = clamp(Math.floor(schedule.activeStartHour), 0, 24)
  const end = clamp(Math.floor(schedule.activeEndHour), 0, 24)
  if (start === end) return 24
  return end > start ? end - start : 24 - start + end
}

/** Active minutes in the longest billing month. */
export function activeMinutesPerMonth(schedule: Pick<CorridorSchedule, 'activeStartHour' | 'activeEndHour' | 'activeDays'>): number {
  const days = new Set(schedule.activeDays.filter(d => Number.isInteger(d) && d >= 0 && d <= 6)).size || 7
  // A 31-day month can hold five of any weekday.
  const activeDaysInMonth = Math.min(DAYS_PER_BILLING_MONTH, Math.ceil((DAYS_PER_BILLING_MONTH / 7) * days))
  return activeDaysInMonth * activeHoursPerDay(schedule) * 60
}

/** Requests a month for this many corridors at this interval. */
export function estimateMonthlyRequests(corridorCount: number, intervalMinutes: number, schedule: Pick<CorridorSchedule, 'activeStartHour' | 'activeEndHour' | 'activeDays'>): number {
  if (corridorCount <= 0) return 0
  const interval = Math.max(1, intervalMinutes)
  return Math.ceil(activeMinutesPerMonth(schedule) / interval) * corridorCount
}

/**
 * The shortest interval, in whole 5-minute steps, that keeps every enabled
 * corridor inside the free allowance for the longest month.
 */
export function autoCorridorIntervalMinutes(corridorCount: number, schedule: Omit<CorridorSchedule, 'mode' | 'intervalMinutes'>): number {
  const budget = Math.max(1, Math.floor(schedule.monthlyFreeRequests * CORRIDOR_BUDGET_SHARE))
  const count = Math.max(1, corridorCount)
  const raw = (activeMinutesPerMonth(schedule) * count) / budget
  const stepped = Math.ceil(raw / 5) * 5
  let interval = clamp(stepped, CORRIDOR_MIN_INTERVAL_MINUTES, CORRIDOR_MAX_INTERVAL_MINUTES)
  // Rounding the count of checks up can tip it over; nudge until it fits.
  while (interval < CORRIDOR_MAX_INTERVAL_MINUTES && estimateMonthlyRequests(count, interval, schedule) > budget) interval += 5
  return interval
}

export function effectiveCorridorIntervalMinutes(corridorCount: number, schedule: CorridorSchedule): number {
  if (schedule.mode === 'CUSTOM') return clamp(Math.round(schedule.intervalMinutes), CORRIDOR_MIN_INTERVAL_MINUTES, CORRIDOR_MAX_INTERVAL_MINUTES)
  return autoCorridorIntervalMinutes(corridorCount, schedule)
}

/** Whether checks may run at this moment, in the company's timezone. */
export function isWithinActiveHours(now: Date, schedule: Pick<CorridorSchedule, 'activeStartHour' | 'activeEndHour' | 'activeDays'>, timeZone: string): boolean {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(now)
  }
  catch {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(now)
  }
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.find(p => p.type === 'weekday')?.value ?? '')
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24
  const days = schedule.activeDays.length ? schedule.activeDays : [0, 1, 2, 3, 4, 5, 6]
  const start = clamp(Math.floor(schedule.activeStartHour), 0, 24)
  const end = clamp(Math.floor(schedule.activeEndHour), 0, 24)
  if (start === end || (start === 0 && end === 24)) return days.includes(weekday)
  if (end > start) return days.includes(weekday) && hour >= start && hour < end
  // Overnight window, e.g. 20 → 6: the early-morning part belongs to the day it started.
  if (hour >= start) return days.includes(weekday)
  return hour < end && days.includes((weekday + 6) % 7)
}

/* ------------------------------------------------------------
   Geometry
   ------------------------------------------------------------ */

function finite(value: unknown): number | null {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? number : null
}

export function isValidPlace(value: unknown): value is CorridorPlace {
  const place = value as CorridorPlace | null
  const lat = finite(place?.latitude)
  const lon = finite(place?.longitude)
  return lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180
}

/** Decodes a Valhalla shape (Google polyline encoding at 6 digits). */
export function decodePolyline6(encoded: string): LatLon[] {
  const points: LatLon[] = []
  let index = 0
  let lat = 0
  let lon = 0
  while (index < encoded.length) {
    for (const which of [0, 1]) {
      let result = 0
      let shift = 0
      let byte: number
      do {
        byte = encoded.charCodeAt(index++) - 63
        result |= (byte & 0x1F) << shift
        shift += 5
      } while (byte >= 0x20 && index < encoded.length)
      const delta = (result & 1) ? ~(result >> 1) : (result >> 1)
      if (which === 0) lat += delta
      else lon += delta
    }
    points.push([lat / 1e6, lon / 1e6])
  }
  return points
}

const EARTH_RADIUS_M = 6_371_000

export function distanceMeters(a: LatLon, b: LatLon): number {
  const toRad = (deg: number) => deg * Math.PI / 180
  const dLat = toRad(b[0] - a[0])
  const dLon = toRad(b[1] - a[1])
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Compass bearing from a to b, 0–359. */
export function bearingDegrees(a: LatLon, b: LatLon): number {
  const toRad = (deg: number) => deg * Math.PI / 180
  const y = Math.sin(toRad(b[1] - a[1])) * Math.cos(toRad(b[0]))
  const x = Math.cos(toRad(a[0])) * Math.sin(toRad(b[0])) - Math.sin(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.cos(toRad(b[1] - a[1]))
  return Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360) % 360
}

/** Thins a line to at most `max` points, keeping both ends. */
export function thinLine(points: LatLon[], max = CORRIDOR_MAX_GEOMETRY_POINTS): LatLon[] {
  if (points.length <= max || max < 2) return points.slice()
  const out: LatLon[] = []
  const step = (points.length - 1) / (max - 1)
  for (let i = 0; i < max; i += 1) out.push(points[Math.round(i * step)]!)
  return out
}

export interface Stopover {
  /** Index into the line where this waypoint sits. */
  index: number
  latitude: number
  longitude: number
  /** Direction of travel, so Google snaps to the right carriageway. */
  heading: number
}

/**
 * Evenly spaced (by distance) points along the line for Google to pass
 * through. The ends are left clear by half a spacing so no stretch is a
 * few meters long.
 */
export function pickStopovers(line: LatLon[], spacingMeters = CORRIDOR_STOPOVER_SPACING_M, max = CORRIDOR_MAX_STOPOVERS): Stopover[] {
  if (line.length < 3) return []
  const cumulative = [0]
  for (let i = 1; i < line.length; i += 1) cumulative.push(cumulative[i - 1]! + distanceMeters(line[i - 1]!, line[i]!))
  const total = cumulative[cumulative.length - 1]!
  const count = Math.min(max, Math.max(1, Math.floor(total / spacingMeters)))
  if (total < 1_000) return []

  const stopovers: Stopover[] = []
  let cursor = 1
  for (let k = 1; k <= count; k += 1) {
    const target = (total * k) / (count + 1)
    while (cursor < line.length - 2 && cumulative[cursor]! < target) cursor += 1
    if (cursor <= 0 || cursor >= line.length - 1) continue
    if (stopovers.length && stopovers[stopovers.length - 1]!.index >= cursor) continue
    const point = line[cursor]!
    stopovers.push({
      index: cursor,
      latitude: point[0],
      longitude: point[1],
      heading: bearingDegrees(line[cursor - 1]!, line[cursor + 1]!),
    })
  }
  return stopovers
}

/* ------------------------------------------------------------
   Google response
   ------------------------------------------------------------ */

/** "123s" / "123.4s" → seconds. */
export function parseGoogleDuration(value: unknown): number | null {
  if (typeof value !== 'string') return finite(value)
  const match = /^(-?\d+(?:\.\d+)?)s$/.exec(value.trim())
  return match ? Number(match[1]) : null
}

/** Level from how much slower than no-traffic: under 15% free flow, then slow, moderate, heavy. */
export function trafficLevelForRatio(travelSeconds: number, staticSeconds: number): TrafficLevel {
  if (!(staticSeconds > 0) || !(travelSeconds > 0)) return 1
  const ratio = travelSeconds / staticSeconds
  if (ratio < 1.15) return 1
  if (ratio < 1.4) return 2
  if (ratio < 1.8) return 3
  return 4
}

/**
 * Turns a computeRoutes response into a reading. `boundaries` are the line
 * indices where each leg starts and ends: [0, stopover indices…, last index].
 */
export function parseGoogleRoute(raw: unknown, boundaries: number[]): CorridorReading | null {
  const route = (raw as { routes?: unknown[] } | null)?.routes?.[0] as {
    duration?: unknown
    staticDuration?: unknown
    distanceMeters?: unknown
    legs?: Array<{ duration?: unknown, staticDuration?: unknown }>
  } | undefined
  if (!route) return null
  const travel = parseGoogleDuration(route.duration)
  if (travel === null) return null
  const staticSeconds = parseGoogleDuration(route.staticDuration) ?? travel

  const segments: CorridorSegment[] = []
  const legs = route.legs ?? []
  if (legs.length === boundaries.length - 1) {
    legs.forEach((leg, i) => {
      const duration = parseGoogleDuration(leg.duration) ?? 0
      const legStatic = parseGoogleDuration(leg.staticDuration) ?? duration
      segments.push({
        startIndex: boundaries[i]!,
        endIndex: boundaries[i + 1]!,
        level: trafficLevelForRatio(duration, legStatic),
        durationSeconds: Math.round(duration),
        staticSeconds: Math.round(legStatic),
      })
    })
  }

  return {
    travelTimeSeconds: Math.round(travel),
    staticSeconds: Math.round(staticSeconds),
    delaySeconds: Math.max(0, Math.round(travel - staticSeconds)),
    distanceMeters: Math.round(finite(route.distanceMeters) ?? 0),
    level: trafficLevelForRatio(travel, staticSeconds),
    segments,
  }
}

export function googleErrorMessage(status: number, raw: unknown): string {
  const body = raw as { error?: { message?: unknown, status?: unknown } } | null
  const message = typeof body?.error?.message === 'string' ? body.error.message : ''
  if (status === 400 && /api key/i.test(message)) return 'Google rejected the Maps API key. Check it under Settings.'
  if (status === 403) return message ? `Google: ${message}` : 'Google refused the request. Make sure the Routes API is turned on for this key.'
  if (status === 429) return 'Google\'s request limit was reached. Checks resume on the next interval.'
  return message ? `Google: ${message}` : `Google responded ${status}.`
}

/**
 * Truck time now: Valhalla's truck time with no traffic, slowed down by the
 * same factor Google sees for cars on this route right now.
 */
export function truckEtaSeconds(truckFreeFlowSeconds: number, reading: Pick<CorridorReading, 'travelTimeSeconds' | 'staticSeconds'>): number {
  if (!(truckFreeFlowSeconds > 0)) return reading.travelTimeSeconds
  const factor = reading.staticSeconds > 0 ? reading.travelTimeSeconds / reading.staticSeconds : 1
  return Math.round(truckFreeFlowSeconds * Math.max(1, factor))
}

export function classifyTrafficTrend(
  currentSeconds: number,
  previousSeconds: number | null | undefined,
  thresholdMinutes = CORRIDOR_TREND_THRESHOLD_MINUTES,
): TrafficTrend {
  if (previousSeconds == null || !Number.isFinite(previousSeconds)) return 'STEADY'
  const delta = (currentSeconds - previousSeconds) / 60
  if (delta >= thresholdMinutes) return 'WORSENING'
  if (delta <= -thresholdMinutes) return 'IMPROVING'
  return 'STEADY'
}

/* ------------------------------------------------------------
   History
   ------------------------------------------------------------ */

function zonedParts(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' })
  }
  catch {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', hour: 'numeric', hourCycle: 'h23' })
  }
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** Hour of week (0 = Sunday midnight) in the given timezone. */
export function hourOfWeek(date: Date, format: Intl.DateTimeFormat): number {
  const parts = format.formatToParts(date)
  const day = WEEKDAYS.indexOf(parts.find(p => p.type === 'weekday')?.value ?? 'Sun')
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24
  return Math.max(0, day) * 24 + hour
}

export interface HourlyAverage {
  /** 0–23 in the company's timezone. */
  hour: number
  averageSeconds: number
  samples: number
}

/** Average travel time for each hour of the day. Hours with no readings are left out. */
export function averageByHour(points: Array<{ recordedAt: Date, travelTimeSeconds: number }>, timeZone: string): HourlyAverage[] {
  const format = zonedParts(timeZone)
  const sums = new Map<number, { total: number, count: number }>()
  for (const point of points) {
    const hour = hourOfWeek(point.recordedAt, format) % 24
    const entry = sums.get(hour) ?? { total: 0, count: 0 }
    entry.total += point.travelTimeSeconds
    entry.count += 1
    sums.set(hour, entry)
  }
  return [...sums.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([hour, { total, count }]) => ({ hour, averageSeconds: Math.round(total / count), samples: count }))
}

/**
 * "Usually" for the hour of the week `at` falls in: the average of earlier
 * readings at that same weekday and hour, ignoring the last few hours so the
 * current jam doesn't count as usual. Null until there are at least 3.
 */
export function usualSecondsAt(
  at: Date,
  points: Array<{ recordedAt: Date, travelTimeSeconds: number }>,
  timeZone: string,
  minSamples = 3,
): number | null {
  const format = zonedParts(timeZone)
  const target = hourOfWeek(at, format)
  const cutoff = at.getTime() - 6 * 60 * 60 * 1000
  let total = 0
  let count = 0
  for (const point of points) {
    if (point.recordedAt.getTime() > cutoff) continue
    if (hourOfWeek(point.recordedAt, format) !== target) continue
    total += point.travelTimeSeconds
    count += 1
  }
  return count >= minSamples ? Math.round(total / count) : null
}

/** Averages readings into fixed buckets so a week of checks stays a readable chart. */
export function bucketReadings(
  points: Array<{ recordedAt: Date, travelTimeSeconds: number, staticSeconds: number, truckEtaSeconds: number }>,
  bucketMs: number,
): Array<{ recordedAt: Date, travelTimeSeconds: number, staticSeconds: number, truckEtaSeconds: number }> {
  const buckets = new Map<number, { travel: number, stat: number, truck: number, count: number }>()
  for (const point of points) {
    const key = Math.floor(point.recordedAt.getTime() / bucketMs) * bucketMs
    const b = buckets.get(key) ?? { travel: 0, stat: 0, truck: 0, count: 0 }
    b.travel += point.travelTimeSeconds
    b.stat += point.staticSeconds
    b.truck += point.truckEtaSeconds
    b.count += 1
    buckets.set(key, b)
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([key, b]) => ({
      recordedAt: new Date(key + bucketMs / 2),
      travelTimeSeconds: Math.round(b.travel / b.count),
      staticSeconds: Math.round(b.stat / b.count),
      truckEtaSeconds: Math.round(b.truck / b.count),
    }))
}

/**
 * Which live-traffic source the company uses for Corridor Watches, set by a
 * dispatcher under Settings → Routing and traffic. CHOOSE lets whoever adds a
 * corridor pick per route; SENSORS keeps everything on the free NYC DOT
 * sensors (Google is never called); GOOGLE uses Google for every corridor.
 */
export type CorridorSourcePolicy = 'CHOOSE' | 'SENSORS' | 'GOOGLE'
export const CORRIDOR_SOURCE_POLICIES: readonly CorridorSourcePolicy[] = ['CHOOSE', 'SENSORS', 'GOOGLE']

/** The sources a new corridor may use under a policy. Google also needs a saved key. */
export function allowedCorridorSources(policy: CorridorSourcePolicy, hasGoogleKey: boolean): { sensors: boolean, google: boolean } {
  return {
    sensors: policy !== 'GOOGLE',
    google: policy !== 'SENSORS' && hasGoogleKey,
  }
}
