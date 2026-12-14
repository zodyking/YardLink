/**
 * Port Authority of NY & NJ live bridge/tunnel crossing-time feed.
 * Undocumented but public; reverse-engineered from the live response.
 */
export const BRIDGE_CROSSING_FEED_URL = 'https://www.panynj.gov/bin/portauthority/crossingtimesapi.json'

/** One poll every 5 minutes gives ~288 points per lane over 24 hours — plenty for the history graph without hammering the feed. */
export const BRIDGE_CROSSING_POLL_INTERVAL_MS = 5 * 60 * 1000

/**
 * Readings are kept five weeks: the traffic forecast reads the past four
 * weeks, with a margin so the oldest week never runs short.
 */
export const BRIDGE_CROSSING_RETENTION_MS = 35 * 24 * 60 * 60 * 1000

/** Minutes of change needed before a trend counts as worsening/improving rather than steady — single-poll noise isn't a trend. */
export const BRIDGE_CROSSING_TREND_THRESHOLD_MINUTES = 2

/** How far back to look for the "worsening or improving" comparison. */
export const BRIDGE_CROSSING_TREND_WINDOW_MS = 30 * 60 * 1000

/**
 * The feed's own direction vocabulary ("toward NY" / "toward NJ"), kept
 * verbatim as the stored and wire value — translating it to another scheme
 * would just be a second place for the two to drift apart.
 */
export const BRIDGE_CROSSING_DIRECTIONS = ['ToNY', 'ToNJ'] as const
export type BridgeCrossingDirection = (typeof BRIDGE_CROSSING_DIRECTIONS)[number]

export type BridgeCrossingTrend = 'IMPROVING' | 'WORSENING' | 'STEADY'

/** One row of the raw feed array. Colors and route ids also exist but are unused. */
export interface BridgeCrossingRawEntry {
  facilityId?: unknown
  facilityModifier?: unknown
  travelDirection?: unknown
  crossingDisplayName?: unknown
  isCrossingClosed?: unknown
  routeTravelTime?: unknown
  routeTravelTimeHist?: unknown
  routeSpeed?: unknown
  routeSpeedHist?: unknown
  infomationalText?: unknown
  timeStamp?: unknown
}

/** One crossing + direction ("lane"), upper level only, as we store and serve it. */
export interface BridgeCrossingLane {
  facilityId: number
  crossingName: string
  direction: BridgeCrossingDirection
  travelTimeMinutes: number
  typicalTimeMinutes: number | null
  speedMph: number | null
  typicalSpeedMph: number | null
  statusText: string | null
  isClosed: boolean
  sourceTimestamp: string | null
}

/** Tunnels are in the feed too, but the page is bridges only. */
const TUNNEL_NAME_RE = /\btunnel\b/i

/**
 * Keep only the lanes the page shows: every bridge's two directions (tunnels
 * are dropped), using the George Washington Bridge's upper level only — its
 * only facility with a level split (`facilityModifier`); every other crossing
 * leaves it blank and is unaffected by dropping "Lower".
 */
export function parseBridgeCrossingFeed(raw: unknown): BridgeCrossingLane[] {
  if (!Array.isArray(raw)) return []
  const lanes: BridgeCrossingLane[] = []

  for (const item of raw) {
    const entry = item as BridgeCrossingRawEntry
    if (!entry || typeof entry !== 'object') continue
    if (String(entry.facilityModifier ?? '') === 'Lower') continue

    const facilityId = Number(entry.facilityId)
    const travelTimeMinutes = Number(entry.routeTravelTime)
    const direction = entry.travelDirection
    if (!Number.isFinite(facilityId)) continue
    if (!Number.isFinite(travelTimeMinutes)) continue
    if (direction !== 'ToNY' && direction !== 'ToNJ') continue

    const crossingName = String(entry.crossingDisplayName ?? '').trim() || `Crossing ${facilityId}`
    if (TUNNEL_NAME_RE.test(crossingName)) continue

    const typical = Number(entry.routeTravelTimeHist)
    const speed = entry.routeSpeed == null ? NaN : Number(entry.routeSpeed)
    const typicalSpeed = entry.routeSpeedHist == null ? NaN : Number(entry.routeSpeedHist)
    const statusText = String(entry.infomationalText ?? '').trim()
    lanes.push({
      facilityId,
      crossingName,
      direction,
      travelTimeMinutes,
      typicalTimeMinutes: Number.isFinite(typical) ? typical : null,
      speedMph: Number.isFinite(speed) ? Math.round(speed) : null,
      typicalSpeedMph: Number.isFinite(typicalSpeed) ? Math.round(typicalSpeed) : null,
      statusText: statusText || null,
      isClosed: Boolean(entry.isCrossingClosed),
      sourceTimestamp: entry.timeStamp == null ? null : String(entry.timeStamp),
    })
  }
  return lanes
}

/** "Worsening"/"improving" vs. a reading from ~30 minutes ago — a single poll's jitter is not a trend. */
export function classifyBridgeCrossingTrend(
  currentMinutes: number,
  previousMinutes: number | null | undefined,
  thresholdMinutes = BRIDGE_CROSSING_TREND_THRESHOLD_MINUTES,
): BridgeCrossingTrend {
  if (previousMinutes == null || !Number.isFinite(previousMinutes)) return 'STEADY'
  const delta = currentMinutes - previousMinutes
  if (delta >= thresholdMinutes) return 'WORSENING'
  if (delta <= -thresholdMinutes) return 'IMPROVING'
  return 'STEADY'
}

/** A stable key for one bridge lane, for grouping snapshot rows into series. */
export function bridgeCrossingLaneKey(facilityId: number, direction: BridgeCrossingDirection): string {
  return `${facilityId}:${direction}`
}

/* ------------------------------------------------------------
   Hourly outlook from past days
   ------------------------------------------------------------ */

/** The port's bridges keep New York time, whatever the company's zone. */
export const BRIDGE_CROSSING_TIME_ZONE = 'America/New_York'
/** Past days the outlook reads from. */
export const BRIDGE_OUTLOOK_DAYS = 28
/** Readings an hour needs on the same weekday before it is trusted over all days. */
const OUTLOOK_MIN_SAMPLES = 6

export interface BridgeHourStat {
  /** 0 Sunday … 6 Saturday, New York time. */
  dow: number
  hour: number
  minutes: number
  mph: number | null
  samples: number
}

export interface BridgeOutlookHour {
  /** Start of the hour, ISO. */
  startsAt: string
  minutes: number
  mph: number | null
  /** Built from this weekday's readings, or from every day's when there were too few. */
  basis: 'WEEKDAY' | 'ALL_DAYS'
}

function zonedDowHour(date: Date, timeZone: string): { dow: number, hour: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', hour12: false }).formatToParts(date)
  const weekday = parts.find(p => p.type === 'weekday')?.value ?? 'Sun'
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24
  return { dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday), hour }
}

/**
 * What the next `hours` hours usually look like, from the averages of past
 * readings at the same weekday and hour (or the same hour on any day when a
 * weekday hasn't enough). Hours with no readings at all are left out.
 */
export function bridgeOutlook(
  stats: readonly BridgeHourStat[],
  now: Date,
  hours = 6,
  timeZone = BRIDGE_CROSSING_TIME_ZONE,
): BridgeOutlookHour[] {
  const byKey = new Map(stats.map(s => [`${s.dow}:${s.hour}`, s]))
  const byHour = new Map<number, { minutes: number, mphSum: number, mphWeight: number, samples: number }>()
  for (const s of stats) {
    const entry = byHour.get(s.hour) ?? { minutes: 0, mphSum: 0, mphWeight: 0, samples: 0 }
    entry.minutes += s.minutes * s.samples
    if (s.mph != null) {
      entry.mphSum += s.mph * s.samples
      entry.mphWeight += s.samples
    }
    entry.samples += s.samples
    byHour.set(s.hour, entry)
  }

  const out: BridgeOutlookHour[] = []
  const firstHour = Math.floor(now.getTime() / 3_600_000) + 1
  for (let i = 0; i < hours; i++) {
    const start = new Date((firstHour + i) * 3_600_000)
    const { dow, hour } = zonedDowHour(start, timeZone)
    const weekday = byKey.get(`${dow}:${hour}`)
    if (weekday && weekday.samples >= OUTLOOK_MIN_SAMPLES) {
      out.push({ startsAt: start.toISOString(), minutes: Math.round(weekday.minutes), mph: weekday.mph == null ? null : Math.round(weekday.mph), basis: 'WEEKDAY' })
      continue
    }
    const all = byHour.get(hour)
    if (!all || !all.samples) continue
    out.push({
      startsAt: start.toISOString(),
      minutes: Math.round(all.minutes / all.samples),
      mph: all.mphWeight ? Math.round(all.mphSum / all.mphWeight) : null,
      basis: 'ALL_DAYS',
    })
  }
  return out
}
