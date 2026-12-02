import { and, asc, desc, eq, gte, inArray, lt } from 'drizzle-orm'
import { trafficCorridorSnapshots, trafficCorridors, type TrafficCorridor } from '../database/schema'
import type { Database } from '../utils/db'
import { countEnabledCorridors, loadRoutingConfig, type RoutingConfig } from '../utils/routing-settings'
import { loadCompanySettings } from '../utils/settings'
import { useValhalla } from './valhalla'
import { googleTrafficAlong } from './google-routes'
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

export interface CorridorView {
  id: string
  name: string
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

function toView(corridor: TrafficCorridor, viewer: Viewer, latest: CorridorLatest | null, spark: number[], segments: CorridorSegment[]): CorridorView {
  return {
    id: corridor.id,
    name: corridor.name,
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
    segments,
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

  const segmentsById = new Map<string, CorridorSegment[]>()
  for (const id of ids) {
    const [last] = await db
      .select({ segments: trafficCorridorSnapshots.segments })
      .from(trafficCorridorSnapshots)
      .where(eq(trafficCorridorSnapshots.corridorId, id))
      .orderBy(desc(trafficCorridorSnapshots.recordedAt))
      .limit(1)
    segmentsById.set(id, asSegments(last?.segments))
  }

  const sparkSince = Date.now() - 6 * 60 * 60 * 1000
  const views = corridors.map((corridor) => {
    const history = byCorridor.get(corridor.id) ?? []
    const recent = history.filter(row => row.recordedAt.getTime() >= sparkSince)
    return toView(
      corridor,
      viewer,
      latestFrom(history, history, timeZone),
      recent.map(row => Math.round((row.travelTimeSeconds / 60) * 10) / 10),
      segmentsById.get(corridor.id) ?? [],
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

  const [last] = await db
    .select({ segments: trafficCorridorSnapshots.segments })
    .from(trafficCorridorSnapshots)
    .where(eq(trafficCorridorSnapshots.corridorId, corridor.id))
    .orderBy(desc(trafficCorridorSnapshots.recordedAt))
    .limit(1)

  const rangeMs = range === 'week' ? 7 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000
  const since = Date.now() - rangeMs
  const inRange = all.filter(row => row.recordedAt.getTime() >= since)
  const points = range === 'week' ? bucketReadings(inRange, 30 * 60 * 1000) : inRange

  const live = inRange.map(row => row.travelTimeSeconds)
  const week = all.filter(row => row.recordedAt.getTime() >= Date.now() - 7 * 24 * 60 * 60 * 1000)

  return {
    corridor: toView(corridor, viewer, latestFrom(all, all, timeZone), [], asSegments(last?.segments)),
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
export async function buildTruckRoute(config: RoutingConfig, places: CorridorPlace[]) {
  return useValhalla(config.valhallaUrl).truckRoute(places, config.truckProfile)
}

function placesOf(corridor: Pick<TrafficCorridor, 'origin' | 'via' | 'destination'>): CorridorPlace[] {
  return [corridor.origin, ...corridor.via, corridor.destination]
}

const inFlight = new Map<string, Promise<void>>()

/**
 * One check: rebuild the truck route first if the truck profile changed (or
 * there is none), then ask Google for live traffic along it and store the
 * reading. Concurrent callers for the same corridor share one check.
 */
export function checkCorridor(db: Database, corridorId: string, config: RoutingConfig): Promise<void> {
  const existing = inFlight.get(corridorId)
  if (existing) return existing

  const run = (async () => {
    try {
      const [corridor] = await db.select().from(trafficCorridors).where(eq(trafficCorridors.id, corridorId)).limit(1)
      if (!corridor) return

      try {
        let geometry = corridor.geometry
        let truckFreeFlow = corridor.truckFreeFlowSeconds
        const profileKey = truckProfileKey(config.truckProfile)
        if (geometry.length < 2 || corridor.routeProfileKey !== profileKey) {
          const route = await buildTruckRoute(config, placesOf(corridor))
          geometry = route.geometry
          truckFreeFlow = route.durationSeconds
          await db.update(trafficCorridors).set({
            geometry,
            lengthMeters: route.lengthMeters,
            truckFreeFlowSeconds: truckFreeFlow,
            routeProfileKey: profileKey,
            updatedAt: new Date(),
          }).where(eq(trafficCorridors.id, corridor.id))
        }

        if (!config.googleMapsApiKey) throw new Error('Add a Google Maps API key under Settings to check traffic.')
        const reading = await googleTrafficAlong(config.googleMapsApiKey, geometry)

        await db.insert(trafficCorridorSnapshots).values({
          corridorId: corridor.id,
          travelTimeSeconds: reading.travelTimeSeconds,
          staticSeconds: reading.staticSeconds,
          truckEtaSeconds: truckEtaSeconds(truckFreeFlow, reading),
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
          .where(eq(trafficCorridors.id, corridor.id))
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

let lastPrune = 0

/**
 * The background tick: check every enabled corridor whose turn has come, if
 * the feature is on, a Google key is saved, and it's within active hours.
 */
export async function runDueCorridorChecks(db: Database, timeZone: string): Promise<{ checked: number, intervalMinutes: number }> {
  const settings = await loadCompanySettings(db, { fresh: true })
  if (!settings.trafficCorridorsEnabled) return { checked: 0, intervalMinutes: 0 }
  const config = await loadRoutingConfig(db, { fresh: true })
  if (!config.googleMapsApiKey) return { checked: 0, intervalMinutes: 0 }

  const enabledCount = await countEnabledCorridors(db)
  const intervalMinutes = effectiveCorridorIntervalMinutes(enabledCount, config.schedule)
  if (!isWithinActiveHours(new Date(), config.schedule, timeZone)) return { checked: 0, intervalMinutes }

  // A minute of slack so a tick that lands a few seconds early doesn't skip a whole interval.
  const dueBefore = new Date(Date.now() - intervalMinutes * 60 * 1000 + 60 * 1000)
  const corridors = await db
    .select({ id: trafficCorridors.id, lastPolledAt: trafficCorridors.lastPolledAt })
    .from(trafficCorridors)
    .where(eq(trafficCorridors.enabled, true))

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

  if (Date.now() - lastPrune > 60 * 60 * 1000) {
    lastPrune = Date.now()
    await db.delete(trafficCorridorSnapshots).where(lt(trafficCorridorSnapshots.recordedAt, new Date(Date.now() - CORRIDOR_RETENTION_MS)))
  }

  return { checked, intervalMinutes }
}
