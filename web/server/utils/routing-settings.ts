import { and, count, eq } from 'drizzle-orm'
import { z } from 'zod'
import { companies, trafficCorridors } from '../database/schema'
import { loadPrimaryCompany } from './company'
import type { DbExecutor } from './db'
import { openSecret, sealSecret } from './secret-box'
import { DEFAULT_TRAFFIC_ENGINE_URL } from '../services/traffic-engine'
import {
  CORRIDOR_BUDGET_SHARE,
  DEFAULT_CORRIDOR_SCHEDULE,
  DEFAULT_TRUCK_PROFILE,
  autoCorridorIntervalMinutes,
  effectiveCorridorIntervalMinutes,
  estimateMonthlyRequests,
  CORRIDOR_SOURCE_POLICIES,
  type CorridorSchedule,
  type CorridorSourcePolicy,
  type RoadPreference,
  type TruckProfile,
} from '#shared/utils/traffic-corridors'

/**
 * Routing and live traffic, entered under Settings → Routing and traffic and
 * kept in `companies.settings.routing`. The Google key is stored sealed and
 * never sent back to a browser.
 */
export interface RoutingConfig {
  googleMapsApiKey: string
  /** Where the app reaches Valhalla. The compose stack runs it at http://valhalla:8002. */
  valhallaUrl: string
  /** Where the app reaches the Traffic Engine. The compose stack runs it at http://traffic-engine:8080. */
  engineUrl: string
  truckProfile: TruckProfile
  schedule: CorridorSchedule
  /** Which live-traffic source corridors use: each corridor's choice, sensors only, or Google only. */
  trafficSource: CorridorSourcePolicy
}

export const DEFAULT_VALHALLA_URL = 'http://valhalla:8002'

const preference = z.enum(['AVOID', 'NEUTRAL', 'PREFER'])

export const truckProfileSchema = z.object({
  heightFt: z.coerce.number().min(6).max(16),
  widthFt: z.coerce.number().min(5).max(12),
  lengthFt: z.coerce.number().min(10).max(120),
  weightLbs: z.coerce.number().min(2_000).max(200_000),
  axleLoadLbs: z.coerce.number().min(2_000).max(80_000),
  axleCount: z.coerce.number().int().min(2).max(12),
  hazmat: z.coerce.boolean(),
  topSpeedMph: z.coerce.number().min(15).max(85),
  highways: preference,
  tolls: preference,
  truckRoutes: preference,
  avoidUnpaved: z.coerce.boolean(),
  avoidFerries: z.coerce.boolean(),
})

export const corridorScheduleSchema = z.object({
  mode: z.enum(['AUTO', 'CUSTOM']),
  intervalMinutes: z.coerce.number().int().min(5).max(1440),
  activeStartHour: z.coerce.number().int().min(0).max(24),
  activeEndHour: z.coerce.number().int().min(0).max(24),
  activeDays: z.array(z.coerce.number().int().min(0).max(6)).min(1, 'Pick at least one day.').max(7),
  monthlyFreeRequests: z.coerce.number().int().min(0).max(1_000_000),
})

export const routingInputSchema = z.object({
  /** Left out or empty keeps the key already saved. */
  googleMapsApiKey: z.string().trim().max(200)
    .refine(value => !value || /^[A-Za-z0-9_-]{20,}$/.test(value), 'That does not look like a Google Maps API key.')
    .optional(),
  clearGoogleMapsApiKey: z.literal(true).optional(),
  valhallaUrl: z.string().trim().max(300)
    .refine(value => !value || /^https?:\/\/[^\s/]+/i.test(value), 'Enter an address like http://valhalla:8002')
    .optional(),
  engineUrl: z.string().trim().max(300)
    .refine(value => !value || /^https?:\/\/[^\s/]+/i.test(value), 'Enter an address like http://traffic-engine:8080')
    .optional(),
  truckProfile: truckProfileSchema.optional(),
  schedule: corridorScheduleSchema.optional(),
  trafficSource: z.enum(['CHOOSE', 'SENSORS', 'GOOGLE']).optional(),
})
export type RoutingInput = z.infer<typeof routingInputSchema>

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function pref(value: unknown, fallback: RoadPreference): RoadPreference {
  return value === 'AVOID' || value === 'NEUTRAL' || value === 'PREFER' ? value : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function profileFrom(raw: unknown): TruckProfile {
  const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const d = DEFAULT_TRUCK_PROFILE
  return {
    heightFt: num(row.heightFt, d.heightFt),
    widthFt: num(row.widthFt, d.widthFt),
    lengthFt: num(row.lengthFt, d.lengthFt),
    weightLbs: num(row.weightLbs, d.weightLbs),
    axleLoadLbs: num(row.axleLoadLbs, d.axleLoadLbs),
    axleCount: num(row.axleCount, d.axleCount),
    hazmat: bool(row.hazmat, d.hazmat),
    topSpeedMph: num(row.topSpeedMph, d.topSpeedMph),
    highways: pref(row.highways, d.highways),
    tolls: pref(row.tolls, d.tolls),
    truckRoutes: pref(row.truckRoutes, d.truckRoutes),
    avoidUnpaved: bool(row.avoidUnpaved, d.avoidUnpaved),
    avoidFerries: bool(row.avoidFerries, d.avoidFerries),
  }
}

function scheduleFrom(raw: unknown): CorridorSchedule {
  const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const d = DEFAULT_CORRIDOR_SCHEDULE
  const days = Array.isArray(row.activeDays)
    ? [...new Set(row.activeDays.filter((v): v is number => Number.isInteger(v) && v >= 0 && v <= 6))].sort()
    : d.activeDays
  return {
    mode: row.mode === 'CUSTOM' ? 'CUSTOM' : 'AUTO',
    intervalMinutes: num(row.intervalMinutes, d.intervalMinutes),
    activeStartHour: num(row.activeStartHour, d.activeStartHour),
    activeEndHour: num(row.activeEndHour, d.activeEndHour),
    activeDays: days.length ? days : d.activeDays,
    monthlyFreeRequests: num(row.monthlyFreeRequests, d.monthlyFreeRequests),
  }
}

function configFromSettings(settings: Record<string, unknown> | null | undefined): RoutingConfig {
  const raw = (settings?.routing && typeof settings.routing === 'object' ? settings.routing : {}) as Record<string, unknown>
  return {
    googleMapsApiKey: openSecret(text(raw.googleMapsApiKey)) || text(process.env.NUXT_GOOGLE_MAPS_API_KEY),
    valhallaUrl: (text(raw.valhallaUrl) || text(process.env.NUXT_VALHALLA_URL) || DEFAULT_VALHALLA_URL).replace(/\/+$/, ''),
    engineUrl: (text(raw.engineUrl) || text(process.env.NUXT_TRAFFIC_ENGINE_URL) || DEFAULT_TRAFFIC_ENGINE_URL).replace(/\/+$/, ''),
    truckProfile: profileFrom(raw.truckProfile),
    schedule: scheduleFrom(raw.schedule),
    trafficSource: (CORRIDOR_SOURCE_POLICIES as readonly unknown[]).includes(raw.trafficSource)
      ? raw.trafficSource as CorridorSourcePolicy
      : 'CHOOSE',
  }
}

let cached: RoutingConfig | null = null
let cachedAt = 0
const TTL_MS = 15_000

export async function loadRoutingConfig(db: DbExecutor, options: { fresh?: boolean } = {}): Promise<RoutingConfig> {
  if (cached && !options.fresh && Date.now() - cachedAt < TTL_MS) return cached
  const company = await loadPrimaryCompany(db)
  cached = configFromSettings(company?.settings as Record<string, unknown> | undefined)
  cachedAt = Date.now()
  return cached
}

export async function saveRoutingConfig(db: DbExecutor, companyId: string, input: RoutingInput): Promise<RoutingConfig> {
  const [row] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, companyId)).limit(1)
  const settings: Record<string, unknown> = { ...(row?.settings ?? {}) }
  const routing: Record<string, unknown> = { ...((settings.routing as Record<string, unknown> | undefined) ?? {}) }

  if (input.clearGoogleMapsApiKey) delete routing.googleMapsApiKey
  else if (input.googleMapsApiKey) routing.googleMapsApiKey = sealSecret(input.googleMapsApiKey)
  if (input.valhallaUrl !== undefined) routing.valhallaUrl = input.valhallaUrl.replace(/\/+$/, '')
  if (input.engineUrl !== undefined) routing.engineUrl = input.engineUrl.replace(/\/+$/, '')
  if (input.truckProfile) routing.truckProfile = input.truckProfile
  if (input.trafficSource) routing.trafficSource = input.trafficSource
  if (input.schedule) {
    routing.schedule = { ...input.schedule, activeDays: [...new Set(input.schedule.activeDays)].sort() }
  }

  settings.routing = routing
  await db.update(companies).set({ settings, updatedAt: new Date() }).where(eq(companies.id, companyId))
  cached = configFromSettings(settings)
  cachedAt = Date.now()
  return cached
}

/** Enabled corridors that use Google; sensor corridors are free and don't count toward the allowance. */
export async function countEnabledCorridors(db: DbExecutor, companyId?: string): Promise<number> {
  const base = and(eq(trafficCorridors.enabled, true), eq(trafficCorridors.source, 'GOOGLE'))
  const where = companyId ? and(base, eq(trafficCorridors.companyId, companyId)) : base
  const [row] = await db.select({ value: count() }).from(trafficCorridors).where(where)
  return Number(row?.value ?? 0)
}

/** What the web app may see, plus the free-tier math for the Settings page. */
export async function summarizeRouting(db: DbExecutor, config: RoutingConfig) {
  // Under "sensors only" Google is never called, so nothing counts toward its allowance.
  const corridors = config.trafficSource === 'SENSORS' ? 0 : await countEnabledCorridors(db)
  const interval = effectiveCorridorIntervalMinutes(corridors, config.schedule)
  const estimated = estimateMonthlyRequests(corridors, interval, config.schedule)
  return {
    hasGoogleKey: Boolean(config.googleMapsApiKey),
    googleKeyHint: config.googleMapsApiKey ? config.googleMapsApiKey.slice(-4) : '',
    valhallaUrl: config.valhallaUrl,
    engineUrl: config.engineUrl,
    truckProfile: config.truckProfile,
    schedule: config.schedule,
    trafficSource: config.trafficSource,
    enabledCorridors: corridors,
    autoIntervalMinutes: autoCorridorIntervalMinutes(corridors, config.schedule),
    intervalMinutes: interval,
    estimatedMonthlyRequests: estimated,
    budgetedMonthlyRequests: Math.floor(config.schedule.monthlyFreeRequests * CORRIDOR_BUDGET_SHARE),
    withinFreeTier: estimated <= config.schedule.monthlyFreeRequests,
  }
}
