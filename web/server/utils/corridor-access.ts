import type { H3Event } from 'h3'
import { z } from 'zod'
import { CORRIDOR_MAX_VIA } from '#shared/utils/traffic-corridors'
import { DEFAULT_TASK_TIMEZONE } from '../services/tasks'
import { loadPrimaryCompany } from './company'
import { loadRoutingConfig } from './routing-settings'
import { requireAuth, type AuthContext } from './session'
import { loadCompanySettings } from './settings'

/**
 * Every Corridor Watch route starts here: signed in, the feature turned on
 * (404 otherwise — hiding the Tools row is never enough on its own), and the
 * routing config and company timezone loaded.
 */
export async function requireCorridorAccess(event: H3Event) {
  const auth: AuthContext = await requireAuth(event)
  const db = useDb()
  const settings = await loadCompanySettings(db)
  if (!settings.trafficCorridorsEnabled) {
    throw createError({ statusCode: 404, statusMessage: 'Not found.' })
  }
  const config = await loadRoutingConfig(db)
  const company = await loadPrimaryCompany(db)
  return {
    auth,
    db,
    config,
    timeZone: company?.timezone || DEFAULT_TASK_TIMEZONE,
    viewer: { userId: auth.userId, isAdmin: auth.role === 'ADMIN' },
  }
}

export const placeSchema = z.object({
  label: z.string().trim().min(1).max(200),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
})

export const routeSchema = z.object({
  origin: placeSchema,
  destination: placeSchema,
  via: z.array(placeSchema).max(CORRIDOR_MAX_VIA).default([]),
})

/** GOOGLE: Routes API, counts toward the free allowance. SENSORS: Traffic Engine (NYC DOT), free, NYC roads only. */
export const corridorSourceSchema = z.enum(['GOOGLE', 'SENSORS']).default('GOOGLE')
