import { and, asc, desc, eq, gte, sql } from 'drizzle-orm'
import { bridgeCrossingSnapshots } from '../database/schema'
import type { Database } from '../utils/db'
import {
  BRIDGE_CROSSING_TIME_ZONE,
  BRIDGE_CROSSING_TREND_WINDOW_MS,
  BRIDGE_OUTLOOK_DAYS,
  type BridgeHourStat,
  bridgeCrossingLaneKey,
  classifyBridgeCrossingTrend,
  type BridgeCrossingDirection,
  type BridgeCrossingTrend,
} from '#shared/utils/bridge-crossings'

export interface BridgeCrossingLaneView {
  facilityId: number
  crossingName: string
  direction: BridgeCrossingDirection
  travelTimeMinutes: number
  typicalTimeMinutes: number | null
  speedMph: number | null
  typicalSpeedMph: number | null
  statusText: string | null
  isClosed: boolean
  trend: BridgeCrossingTrend
  sourceTimestamp: string | null
  recordedAt: Date
}

/**
 * The most recent reading timestamp across every lane, or null if the table
 * is empty. Used both to decide whether an on-demand refresh is worth
 * kicking off and to show the page's own "last updated" stamp.
 */
export async function latestBridgeCrossingRecordedAt(db: Database): Promise<Date | null> {
  const [row] = await db
    .select({ recordedAt: bridgeCrossingSnapshots.recordedAt })
    .from(bridgeCrossingSnapshots)
    .orderBy(desc(bridgeCrossingSnapshots.recordedAt))
    .limit(1)
  return row?.recordedAt ?? null
}

/** Every lane's latest reading, with a trend against a reading from ~30 minutes earlier. */
export async function listBridgeCrossingLanes(db: Database): Promise<BridgeCrossingLaneView[]> {
  const newest = await latestBridgeCrossingRecordedAt(db)
  if (!newest) return []

  // Windowed off the newest reading actually on hand, not wall-clock time, so
  // a lane keeps showing its last known reading (with a trend) if the feed or
  // the poll has gone stale, instead of quietly going empty 30+ minutes later.
  const since = new Date(newest.getTime() - BRIDGE_CROSSING_TREND_WINDOW_MS - 5 * 60 * 1000)
  const rows = await db
    .select()
    .from(bridgeCrossingSnapshots)
    .where(gte(bridgeCrossingSnapshots.recordedAt, since))
    .orderBy(asc(bridgeCrossingSnapshots.recordedAt))

  type Row = (typeof rows)[number]
  const latestByLane = new Map<string, Row>()
  const earliestByLane = new Map<string, Row>()
  for (const row of rows) {
    const key = bridgeCrossingLaneKey(row.facilityId, row.direction)
    if (!earliestByLane.has(key)) earliestByLane.set(key, row)
    latestByLane.set(key, row)
  }

  const views = [...latestByLane.values()]
    .map((latest) => {
      const key = bridgeCrossingLaneKey(latest.facilityId, latest.direction)
      const previous = earliestByLane.get(key)?.travelTimeMinutes ?? null
      return {
        facilityId: latest.facilityId,
        crossingName: latest.crossingName,
        direction: latest.direction,
        travelTimeMinutes: latest.travelTimeMinutes,
        typicalTimeMinutes: latest.typicalTimeMinutes,
        speedMph: latest.speedMph,
        typicalSpeedMph: latest.typicalSpeedMph,
        statusText: latest.statusText,
        isClosed: latest.isClosed,
        trend: classifyBridgeCrossingTrend(latest.travelTimeMinutes, previous),
        sourceTimestamp: latest.sourceTimestamp,
        recordedAt: latest.recordedAt,
      }
    })

  // Fastest crossing first, judged by its quicker direction (a closed lane
  // never counts as quick). Lanes of one crossing stay next to each other,
  // in a fixed direction order, since clients group consecutive lanes into
  // one card per crossing.
  const fastestByFacility = new Map<number, number>()
  for (const lane of views) {
    const minutes = lane.isClosed ? Number.POSITIVE_INFINITY : lane.travelTimeMinutes
    fastestByFacility.set(lane.facilityId, Math.min(fastestByFacility.get(lane.facilityId) ?? Number.POSITIVE_INFINITY, minutes))
  }
  return views.sort((a, b) =>
    fastestByFacility.get(a.facilityId)! - fastestByFacility.get(b.facilityId)!
    || a.crossingName.localeCompare(b.crossingName)
    || a.facilityId - b.facilityId
    || a.direction.localeCompare(b.direction),
  )
}

export interface BridgeCrossingHistoryPoint {
  crossingName: string
  travelTimeMinutes: number
  typicalTimeMinutes: number | null
  speedMph: number | null
  typicalSpeedMph: number | null
  statusText: string | null
  isClosed: boolean
  recordedAt: Date
}

/** Up to the last 24 hours of readings for one lane, oldest first, for the detail graph. */
export async function bridgeCrossingLaneHistory(
  db: Database,
  facilityId: number,
  direction: BridgeCrossingDirection,
  hours = 24,
): Promise<BridgeCrossingHistoryPoint[]> {
  const since = new Date(Date.now() - hours * 60 * 60 * 1000)
  return db
    .select({
      crossingName: bridgeCrossingSnapshots.crossingName,
      travelTimeMinutes: bridgeCrossingSnapshots.travelTimeMinutes,
      typicalTimeMinutes: bridgeCrossingSnapshots.typicalTimeMinutes,
      speedMph: bridgeCrossingSnapshots.speedMph,
      typicalSpeedMph: bridgeCrossingSnapshots.typicalSpeedMph,
      statusText: bridgeCrossingSnapshots.statusText,
      isClosed: bridgeCrossingSnapshots.isClosed,
      recordedAt: bridgeCrossingSnapshots.recordedAt,
    })
    .from(bridgeCrossingSnapshots)
    .where(and(
      eq(bridgeCrossingSnapshots.facilityId, facilityId),
      eq(bridgeCrossingSnapshots.direction, direction),
      gte(bridgeCrossingSnapshots.recordedAt, since),
    ))
    .orderBy(asc(bridgeCrossingSnapshots.recordedAt))
}

/** The current reading plus a trend, derived from an already-fetched history (last ~24h). */
export function summarizeBridgeCrossingHistory(
  facilityId: number,
  direction: BridgeCrossingDirection,
  history: BridgeCrossingHistoryPoint[],
): Omit<BridgeCrossingLaneView, 'sourceTimestamp'> | null {
  const latest = history[history.length - 1]
  if (!latest) return null

  const previousCutoff = latest.recordedAt.getTime() - BRIDGE_CROSSING_TREND_WINDOW_MS
  let previous: number | null = null
  for (const point of history) {
    if (point.recordedAt.getTime() <= previousCutoff) previous = point.travelTimeMinutes
    else break
  }

  return {
    facilityId,
    crossingName: latest.crossingName,
    direction,
    travelTimeMinutes: latest.travelTimeMinutes,
    typicalTimeMinutes: latest.typicalTimeMinutes,
    speedMph: latest.speedMph,
    typicalSpeedMph: latest.typicalSpeedMph,
    statusText: latest.statusText,
    isClosed: latest.isClosed,
    trend: classifyBridgeCrossingTrend(latest.travelTimeMinutes, previous),
    recordedAt: latest.recordedAt,
  }
}

/** Average crossing time and speed per weekday and hour (New York time) over the past weeks, open lanes only. */
export async function bridgeCrossingHourStats(
  db: Database,
  facilityId: number,
  direction: BridgeCrossingDirection,
): Promise<BridgeHourStat[]> {
  const since = new Date(Date.now() - BRIDGE_OUTLOOK_DAYS * 24 * 60 * 60 * 1000)
  // The zone is a fixed constant written into the SQL, not a bound value:
  // Postgres matches GROUP BY to the select list by text, and two bound
  // copies ($1, $3) of the same zone don't match.
  const zone = sql.raw(`'${BRIDGE_CROSSING_TIME_ZONE}'`)
  const local = sql`(${bridgeCrossingSnapshots.recordedAt} at time zone ${zone})`
  const dow = sql<number>`extract(dow from ${local})::int`
  const hour = sql<number>`extract(hour from ${local})::int`
  const rows = await db
    .select({
      dow,
      hour,
      minutes: sql<number>`avg(${bridgeCrossingSnapshots.travelTimeMinutes})::float8`,
      mph: sql<number | null>`avg(${bridgeCrossingSnapshots.speedMph})::float8`,
      samples: sql<number>`count(*)::int`,
    })
    .from(bridgeCrossingSnapshots)
    .where(and(
      eq(bridgeCrossingSnapshots.facilityId, facilityId),
      eq(bridgeCrossingSnapshots.direction, direction),
      eq(bridgeCrossingSnapshots.isClosed, false),
      gte(bridgeCrossingSnapshots.recordedAt, since),
    ))
    .groupBy(dow, hour)
  return rows.map(row => ({
    dow: Number(row.dow),
    hour: Number(row.hour),
    minutes: Number(row.minutes),
    mph: row.mph == null ? null : Number(row.mph),
    samples: Number(row.samples),
  }))
}
