import { and, asc, desc, eq, gte, inArray, lt } from 'drizzle-orm'
import { trafficCorridorSnapshots, trafficCorridors, type TrafficCorridor } from '../database/schema'
import type { Database } from '../utils/db'
import { countEnabledCorridors, loadRoutingConfig, type RoutingConfig } from '../utils/routing-settings'
import { loadCompanySettings } from '../utils/settings'
import { useValhalla } from './valhalla'
import { googleTrafficAlong } from './google-routes'
import { useTrafficEngine, TrafficEngineError, type EngineCorridorBody, type EngineIncident, type EngineLive } from './traffic-engine'
import {
  engineRoutePoints,
  matchSensorsToRoute,
  sensorCorridorReading,
  sensorCoverage,
  type SensorMatch,
} from '#shared/utils/corridor-sensors'
import {
  CORRIDOR_RETENTION_MS,
  CORRIDOR_TREND_WINDOW_MS,
  averageByHour,
  bucketReadings,
  classifyTrafficTrend,
  effectiveCorridorIntervalMinutes,
  isWithinActiveHours,
  truckEtaSeconds,
  truckProfileKey,
  usualSecondsAt,
  type CorridorPlace,
  type CorridorSegment,
  type LatLon,
  type TrafficLevel,
  type TrafficTrend,
} from '#shared/utils/traffic-corridors'

export interface CorridorLatest {
  travelTimeSeconds: number
  staticSeconds: number
  truckEtaSeconds: number
  delaySeconds: number
  level: TrafficLevel
  trend: TrafficTrend
  /** Average at this weekday and hour from earlier weeks; null until there's enough history. */
  usualSeconds: number | null
  recordedAt: Date
}

export type CorridorSource = 'GOOGLE' | 'SENSORS'

export interface CorridorIncident {
  type: string
  description: string
  road: string
  direction: string
  latitude: number
  longitude: number
  /** road_and_direction_match, or possible when the feed's road or direction is broad. */
  match: string
  distanceMeters: number
}

export interface CorridorView {
  id: string
  name: string
  source: CorridorSource
  /** SENSORS: share of the route NYC DOT sensors cover. */
  sensorCoverage: number | null
  /** SENSORS: share timed by a live sensor in the latest check. */
  liveCoverage: number | null
  incidents: CorridorIncident[]
  /** ok · not_configured · error · stale · null (Google corridors) */
  incidentStatus: string | null
  origin: CorridorPlace
  destination: CorridorPlace
  via: CorridorPlace[]
  geometry: Array<[number, number]>
  lengthMeters: number
  truckFreeFlowSeconds: number
  enabled: boolean
  lastError: string | null
  lastPolledAt: Date | null
  canEdit: boolean
  latest: CorridorLatest | null
  /** Live minutes over the last 6 hours, for the list's sparkline. */
  spark: number[]
  /** The latest check's stretches, for coloring the line. */
  segments: CorridorSegment[]
}

interface Viewer {
  userId: string
  isAdmin: boolean
}

type SnapshotRow = {
  corridorId: string
  travelTimeSeconds: number
  staticSeconds: number
  truckEtaSeconds: number
  delaySeconds: number
  level: number
  recordedAt: Date
}

const snapshotColumns = {
  corridorId: trafficCorridorSnapshots.corridorId,
  travelTimeSeconds: trafficCorridorSnapshots.travelTimeSeconds,
  staticSeconds: trafficCorridorSnapshots.staticSeconds,
  truckEtaSeconds: trafficCorridorSnapshots.truckEtaSeconds,
  delaySeconds: trafficCorridorSnapshots.delaySeconds,
  level: trafficCorridorSnapshots.level,
  recordedAt: trafficCorridorSnapshots.recordedAt,
}

function asLevel(value: number): TrafficLevel {
  return value === 2 || value === 3 || value === 4 ? value : 1
}

function asSegments(value: unknown): CorridorSegment[] {
  return Array.isArray(value) ? value as CorridorSegment[] : []
}

function latestFrom(rows: SnapshotRow[], usualPool: SnapshotRow[], timeZone: string): CorridorLatest | null {
  const latest = rows[rows.length - 1]
  if (!latest) return null
  const cutoff = latest.recordedAt.getTime() - CORRIDOR_TREND_WINDOW_MS
  let previous: number | null = null
  for (const row of rows) {
    if (row.recordedAt.getTime() <= cutoff) previous = row.travelTimeSeconds
    else break
  }
  return {
    travelTimeSeconds: latest.travelTimeSeconds,
    staticSeconds: latest.staticSeconds,
    truckEtaSeconds: latest.truckEtaSeconds,
    delaySeconds: latest.delaySeconds,
    level: asLevel(latest.level),
    trend: classifyTrafficTrend(latest.travelTimeSeconds, previous),
    usualSeconds: usualSecondsAt(latest.recordedAt, usualPool, timeZone),
    recordedAt: latest.recordedAt,
  }
}

interface LastExtras {
  segments: CorridorSegment[]
  coverage: number | null
  incidents: CorridorIncident[]
  incidentStatus: string | null
}

const NO_EXTRAS: LastExtras = { segments: [], coverage: null, incidents: [], incidentStatus: null }

function toView(corridor: TrafficCorridor, viewer: Viewer, latest: CorridorLatest | null, spark: number[], extras: LastExtras): CorridorView {
  const source: CorridorSource = corridor.source === 'SENSORS' ? 'SENSORS' : 'GOOGLE'
  return {
    id: corridor.id,
    name: corridor.name,
    source,
    sensorCoverage: corridor.sensorCoverage,
    liveCoverage: source === 'SENSORS' ? extras.coverage : null,
    incidents: extras.incidents,
    incidentStatus: source === 'SENSORS' ? extras.incidentStatus : null,
    origin: corridor.origin,
    destination: corridor.destination,
    via: corridor.via,
    geometry: corridor.geometry,
    lengthMeters: corridor.lengthMeters,
    truckFreeFlowSeconds: corridor.truckFreeFlowSeconds,
    enabled: corridor.enabled,
    lastError: corridor.lastError,
    lastPolledAt: corridor.lastPolledAt,
    canEdit: viewer.isAdmin || corridor.createdByUserId === viewer.userId,
    latest,
    spark,
    segments: extras.segments,
  }
}

async function lastExtras(db: Database, corridorId: string): Promise<LastExtras> {
  const [last] = await db
    .select({
      segments: trafficCorridorSnapshots.segments,
      coverage: trafficCorridorSnapshots.coverage,
      incidents: trafficCorridorSnapshots.incidents,
      incidentStatus: trafficCorridorSnapshots.incidentStatus,
    })
    .from(trafficCorridorSnapshots)
    .where(eq(trafficCorridorSnapshots.corridorId, corridorId))
    .orderBy(desc(trafficCorridorSnapshots.recordedAt))
    .limit(1)
  if (!last) return NO_EXTRAS
  return {
    segments: asSegments(last.segments),
    coverage: last.coverage,
    incidents: Array.isArray(last.incidents) ? last.incidents as CorridorIncident[] : [],
    incidentStatus: last.incidentStatus,
  }
}

/** Every corridor of the company, busiest first, with its latest reading and a 6-hour sparkline. */
export async function listCorridors(db: Database, companyId: string, viewer: Viewer, timeZone: string): Promise<CorridorView[]> {
  const corridors = await db.select().from(trafficCorridors).where(eq(trafficCorridors.companyId, companyId)).orderBy(asc(trafficCorridors.createdAt))
  if (!corridors.length) return []
  const ids = corridors.map(c => c.id)

  // Five weeks of the slim columns for "usual" times; small (a few thousand rows per corridor at most).
  const rows = await db
    .select(snapshotColumns)
    .from(trafficCorridorSnapshots)
    .where(and(inArray(trafficCorridorSnapshots.corridorId, ids), gte(trafficCorridorSnapshots.recordedAt, new Date(Date.now() - CORRIDOR_RETENTION_MS))))
    .orderBy(asc(trafficCorridorSnapshots.recordedAt))

  const byCorridor = new Map<string, SnapshotRow[]>()
  for (const row of rows) {
    const list = byCorridor.get(row.corridorId) ?? []
    list.push(row)
    byCorridor.set(row.corridorId, list)
  }

  const extrasById = new Map<string, LastExtras>()
  for (const id of ids) extrasById.set(id, await lastExtras(db, id))

  const sparkSince = Date.now() - 6 * 60 * 60 * 1000
  const views = corridors.map((corridor) => {
    const history = byCorridor.get(corridor.id) ?? []
    const recent = history.filter(row => row.recordedAt.getTime() >= sparkSince)
    return toView(
      corridor,
      viewer,
      latestFrom(history, history, timeZone),
      recent.map(row => Math.round((row.travelTimeSeconds / 60) * 10) / 10),
      extrasById.get(corridor.id) ?? NO_EXTRAS,
    )
  })

  // Worst traffic first, so trouble is at the top; then by name.
  return views.sort((a, b) =>
    (b.latest?.level ?? 0) - (a.latest?.level ?? 0)
    || (b.latest?.delaySeconds ?? 0) - (a.latest?.delaySeconds ?? 0)
    || a.name.localeCompare(b.name),
  )
}

export async function loadCorridor(db: Database, companyId: string, id: string): Promise<TrafficCorridor | null> {
  const [corridor] = await db
    .select()
    .from(trafficCorridors)
    .where(and(eq(trafficCorridors.id, id), eq(trafficCorridors.companyId, companyId)))
    .limit(1)
  return corridor ?? null
}

export type CorridorRange = 'day' | 'week'

/** One corridor with its chart data: the last day (every check) or week (30-minute averages), and averages by hour of day. */
export async function corridorDetail(db: Database, corridor: TrafficCorridor, viewer: Viewer, range: CorridorRange, timeZone: string) {
  const all = await db
    .select(snapshotColumns)
    .from(trafficCorridorSnapshots)
    .where(and(eq(trafficCorridorSnapshots.corridorId, corridor.id), gte(trafficCorridorSnapshots.recordedAt, new Date(Date.now() - CORRIDOR_RETENTION_MS))))
    .orderBy(asc(trafficCorridorSnapshots.recordedAt))

  const extras = await lastExtras(db, corridor.id)

  const rangeMs = range === 'week' ? 7 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000
  const since = Date.now() - rangeMs
  const inRange = all.filter(row => row.recordedAt.getTime() >= since)
  const points = range === 'week' ? bucketReadings(inRange, 30 * 60 * 1000) : inRange

  const live = inRange.map(row => row.travelTimeSeconds)
  const week = all.filter(row => row.recordedAt.getTime() >= Date.now() - 7 * 24 * 60 * 60 * 1000)

  return {
    corridor: toView(corridor, viewer, latestFrom(all, all, timeZone), [], extras),
    range,
    history: points.map(point => ({
      recordedAt: point.recordedAt,
      travelTimeSeconds: point.travelTimeSeconds,
      staticSeconds: point.staticSeconds,
      truckEtaSeconds: point.truckEtaSeconds,
    })),
    stats: live.length
      ? {
          minSeconds: Math.min(...live),
          maxSeconds: Math.max(...live),
          averageSeconds: Math.round(live.reduce((a, b) => a + b, 0) / live.length),
          checks: live.length,
        }
      : null,
    byHour: averageByHour(week, timeZone),
  }
}

/* ------------------------------------------------------------
   Building and checking
   ------------------------------------------------------------ */

/** Valhalla truck route for these places. Free; used for previews, new corridors and rebuilds. */
export async function buildTruckRoute(config: RoutingConfig, places: CorridorPlace[], options: { direct?: boolean } = {}) {
  return useValhalla(config.valhallaUrl).truckRoute(places, config.truckProfile, options)
}

/** A corridor watches the road between its stops, so it is always built direct. */
export function buildCorridorRoute(config: RoutingConfig, places: CorridorPlace[]) {
  return buildTruckRoute(config, places, { direct: true })
}

function placesOf(corridor: Pick<TrafficCorridor, 'origin' | 'via' | 'destination'>): CorridorPlace[] {
  return [corridor.origin, ...corridor.via, corridor.destination]
}

/** NYC DOT links along a route, from the engine's sensor list. Free: no upstream request. */
export async function matchRouteSensors(config: RoutingConfig, geometry: LatLon[], lengthMeters: number) {
  const sensors = await useTrafficEngine(config.engineUrl).sensors()
  const matches = matchSensorsToRoute(geometry, sensors.map(s => ({ id: String(s.id), name: s.name, geometry: s.geometry })))
  return { matches, coverage: sensorCoverage(matches, lengthMeters), sensorsKnown: sensors.length }
}

/** The engine's copy of a SENSORS corridor: one-way, forward only, the route line for incident matching. */
export function engineCorridorBody(name: string, geometry: LatLon[], matches: SensorMatch[]): EngineCorridorBody {
  return {
    name: name.slice(0, 120),
    provider: 'nyc_dot',
    points: engineRoutePoints(geometry),
    forward: { label: 'Yard Link corridor', link_ids: matches.map(m => m.linkId) },
    reverse: { label: 'Not watched', link_ids: [] },
    incident_road: '',
    incident_radius_m: 150,
  }
}

function asMatches(value: unknown): SensorMatch[] {
  return Array.isArray(value) ? value as SensorMatch[] : []
}

/**
 * Rebuilds the corridor's truck route when the truck profile changed (or it
 * has none). For a SENSORS corridor, the sensors are matched again and the
 * engine's copy replaced. Returns the corridor as it now stands.
 */
async function ensureCurrentRoute(db: Database, corridor: TrafficCorridor, config: RoutingConfig): Promise<TrafficCorridor> {
  const profileKey = truckProfileKey(config.truckProfile)
  if (corridor.geometry.length >= 2 && corridor.routeProfileKey === profileKey) return corridor

  const route = await buildCorridorRoute(config, placesOf(corridor))
  const patch: Partial<typeof trafficCorridors.$inferInsert> = {
    geometry: route.geometry,
    lengthMeters: route.lengthMeters,
    truckFreeFlowSeconds: route.durationSeconds,
    routeProfileKey: profileKey,
    updatedAt: new Date(),
  }
  if (corridor.source === 'SENSORS') {
    const { matches, coverage } = await matchRouteSensors(config, route.geometry, route.lengthMeters)
    patch.sensorMatches = matches
    patch.sensorCoverage = coverage
    if (matches.length) {
      const engine = useTrafficEngine(config.engineUrl)
      const body = engineCorridorBody(corridor.name, route.geometry, matches)
      if (corridor.engineCorridorId != null) await engine.replaceCorridor(corridor.engineCorridorId, body)
      else patch.engineCorridorId = (await engine.createCorridor(body)).id
    }
  }
  const [updated] = await db.update(trafficCorridors).set(patch).where(eq(trafficCorridors.id, corridor.id)).returning()
  return updated ?? corridor
}

const inFlight = new Map<string, Promise<void>>()

/**
 * One Google check: rebuild the truck route first if the truck profile
 * changed, then ask Google for live traffic along it and store the reading.
 * Concurrent callers for the same corridor share one check.
 */
export function checkCorridor(db: Database, corridorId: string, config: RoutingConfig): Promise<void> {
  const existing = inFlight.get(corridorId)
  if (existing) return existing

  const run = (async () => {
    try {
      const [found] = await db.select().from(trafficCorridors).where(eq(trafficCorridors.id, corridorId)).limit(1)
      if (!found) return
      if (found.source === 'SENSORS') {
        await syncSensorCorridors(db, config, [found.id])
        return
      }

      try {
        const corridor = await ensureCurrentRoute(db, found, config)
        if (!config.googleMapsApiKey) throw new Error('Add a Google Maps API key under Settings to check traffic.')
        const reading = await googleTrafficAlong(config.googleMapsApiKey, corridor.geometry)

        await db.insert(trafficCorridorSnapshots).values({
          corridorId: corridor.id,
          source: 'GOOGLE',
          travelTimeSeconds: reading.travelTimeSeconds,
          staticSeconds: reading.staticSeconds,
          truckEtaSeconds: truckEtaSeconds(corridor.truckFreeFlowSeconds, reading),
          delaySeconds: reading.delaySeconds,
          distanceMeters: reading.distanceMeters,
          level: reading.level,
          segments: reading.segments,
        })
        await db.update(trafficCorridors)
          .set({ lastPolledAt: new Date(), lastError: null })
          .where(eq(trafficCorridors.id, corridor.id))
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // Stamped as checked either way, so a failing corridor waits its turn
        // like the others instead of being retried (and billed) every minute.
        await db.update(trafficCorridors)
          .set({ lastPolledAt: new Date(), lastError: message.slice(0, 300) })
          .where(eq(trafficCorridors.id, found.id))
        throw error
      }
    }
    finally {
      inFlight.delete(corridorId)
    }
  })()

  inFlight.set(corridorId, run)
  return run
}

function toIncidents(raw: EngineIncident[] | undefined): CorridorIncident[] {
  return (raw ?? []).slice(0, 10).map(e => ({
    type: String(e.type ?? 'Incident').slice(0, 100),
    description: String(e.description ?? '').slice(0, 400),
    road: String(e.road ?? '').slice(0, 120),
    direction: String(e.direction ?? '').slice(0, 40),
    latitude: Number(e.latitude),
    longitude: Number(e.longitude),
    match: String(e.match ?? 'possible'),
    distanceMeters: Number(e.distance_from_corridor_m ?? 0),
  }))
}

let sensorSyncRunning: Promise<void> | null = null

/**
 * SENSORS corridors: read every reading the engine holds in one local call
 * (the engine polls NYC DOT on its own; this costs nothing upstream) and
 * store a snapshot for each corridor whose engine reading is newer than the
 * last one stored. Missing engine copies (say, a wiped engine volume) are
 * recreated.
 */
export async function syncSensorCorridors(db: Database, config: RoutingConfig, onlyIds?: string[]): Promise<void> {
  if (sensorSyncRunning) return sensorSyncRunning
  sensorSyncRunning = (async () => {
    const all = await db.select().from(trafficCorridors).where(and(eq(trafficCorridors.enabled, true), eq(trafficCorridors.source, 'SENSORS')))
    const corridors = onlyIds ? all.filter(c => onlyIds.includes(c.id)) : all
    if (!corridors.length) return

    const engine = useTrafficEngine(config.engineUrl)
    let live: EngineLive[]
    try {
      live = await engine.liveAll()
    }
    catch (error) {
      const message = error instanceof Error ? error.message : 'The traffic engine is not reachable right now.'
      for (const c of corridors) await db.update(trafficCorridors).set({ lastError: message }).where(eq(trafficCorridors.id, c.id))
      return
    }
    const byEngineId = new Map(live.map(l => [l.corridor_id, l]))

    for (const found of corridors) {
      try {
        const corridor = await ensureCurrentRoute(db, found, config)
        const matches = asMatches(corridor.sensorMatches)
        if (!matches.length) {
          await db.update(trafficCorridors)
            .set({ lastError: 'No NYC DOT sensors lie along this route. Switch it to Google for live traffic.' })
            .where(eq(trafficCorridors.id, corridor.id))
          continue
        }
        if (corridor.engineCorridorId == null || !byEngineId.has(corridor.engineCorridorId)) {
          const created = await engine.createCorridor(engineCorridorBody(corridor.name, corridor.geometry, matches))
          await db.update(trafficCorridors).set({ engineCorridorId: created.id }).where(eq(trafficCorridors.id, corridor.id))
          continue // The engine fills it on its next poll.
        }

        const reading = byEngineId.get(corridor.engineCorridorId)!
        const checkedAt = reading.checked_at ? new Date(reading.checked_at) : null
        if (!checkedAt || Number.isNaN(checkedAt.getTime())) continue
        if (corridor.lastPolledAt && checkedAt <= corridor.lastPolledAt) continue

        const result = sensorCorridorReading({
          routeMeters: corridor.lengthMeters,
          truckFreeFlowSeconds: corridor.truckFreeFlowSeconds,
          matches,
          live: (reading.forward.segments ?? []).map(s => ({ id: String(s.id), travel_time_seconds: s.travel_time_seconds, speed_mph: s.speed_mph })),
        })
        if (!result) {
          await db.update(trafficCorridors)
            .set({ lastPolledAt: checkedAt, lastError: 'None of this route\'s NYC DOT sensors has a current reading.' })
            .where(eq(trafficCorridors.id, corridor.id))
          continue
        }

        await db.insert(trafficCorridorSnapshots).values({
          corridorId: corridor.id,
          source: 'SENSORS',
          travelTimeSeconds: result.travelTimeSeconds,
          staticSeconds: result.staticSeconds,
          truckEtaSeconds: result.truckEtaSeconds,
          delaySeconds: result.delaySeconds,
          distanceMeters: result.distanceMeters,
          level: result.level,
          segments: result.segments,
          coverage: result.coverage,
          incidents: reading.forward.incident_status === 'ok' ? toIncidents(reading.forward.incidents) : [],
          incidentStatus: reading.forward.incident_status ?? null,
          recordedAt: checkedAt,
        })
        await db.update(trafficCorridors)
          .set({ lastPolledAt: checkedAt, lastError: null })
          .where(eq(trafficCorridors.id, corridor.id))
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await db.update(trafficCorridors).set({ lastError: message.slice(0, 300) }).where(eq(trafficCorridors.id, found.id))
        if (!(error instanceof TrafficEngineError)) console.warn('[corridor-sensors]', found.id, message)
      }
    }
  })().finally(() => {
    sensorSyncRunning = null
  })
  return sensorSyncRunning
}

let lastPrune = 0

/**
 * The background tick. SENSORS corridors sync from the engine every tick
 * (free). GOOGLE corridors are checked when their turn has come, if a key is
 * saved and it's within active hours.
 */
export async function runDueCorridorChecks(db: Database, timeZone: string): Promise<{ checked: number, intervalMinutes: number }> {
  const settings = await loadCompanySettings(db, { fresh: true })
  if (!settings.trafficCorridorsEnabled) return { checked: 0, intervalMinutes: 0 }
  const config = await loadRoutingConfig(db, { fresh: true })

  await syncSensorCorridors(db, config).catch((error) => {
    console.warn('[corridor-sensors]', error instanceof Error ? error.message : error)
  })

  if (Date.now() - lastPrune > 60 * 60 * 1000) {
    lastPrune = Date.now()
    await db.delete(trafficCorridorSnapshots).where(lt(trafficCorridorSnapshots.recordedAt, new Date(Date.now() - CORRIDOR_RETENTION_MS)))
  }

  // "Sensors only" in Settings: Google is never called, whatever corridors exist.
  if (!config.googleMapsApiKey || config.trafficSource === 'SENSORS') return { checked: 0, intervalMinutes: 0 }
  const enabledCount = await countEnabledCorridors(db)
  const intervalMinutes = effectiveCorridorIntervalMinutes(enabledCount, config.schedule)
  if (!isWithinActiveHours(new Date(), config.schedule, timeZone)) return { checked: 0, intervalMinutes }

  // A minute of slack so a tick that lands a few seconds early doesn't skip a whole interval.
  const dueBefore = new Date(Date.now() - intervalMinutes * 60 * 1000 + 60 * 1000)
  const corridors = await db
    .select({ id: trafficCorridors.id, lastPolledAt: trafficCorridors.lastPolledAt })
    .from(trafficCorridors)
    .where(and(eq(trafficCorridors.enabled, true), eq(trafficCorridors.source, 'GOOGLE')))

  let checked = 0
  for (const corridor of corridors) {
    if (corridor.lastPolledAt && corridor.lastPolledAt > dueBefore) continue
    try {
      await checkCorridor(db, corridor.id, config)
      checked += 1
    }
    catch (error) {
      console.warn('[corridor-check]', corridor.id, error instanceof Error ? error.message : error)
    }
  }

  return { checked, intervalMinutes }
}
