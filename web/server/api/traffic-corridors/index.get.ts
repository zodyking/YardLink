import { allowedCorridorSources, effectiveCorridorIntervalMinutes, isWithinActiveHours } from '#shared/utils/traffic-corridors'
import { listCorridors } from '../../services/traffic-corridors'
import { requireCorridorAccess } from '../../utils/corridor-access'
import { countEnabledCorridors } from '../../utils/routing-settings'

/**
 * Every corridor the company watches, worst traffic first, each with its
 * latest Google reading, trend, "usual for this hour" and a 6-hour sparkline.
 * Opening this never calls Google: checks only run on the server's schedule,
 * which is what keeps the account inside the free allowance.
 */
export default defineEventHandler(async (event) => {
  const { auth, db, config, timeZone, viewer } = await requireCorridorAccess(event)
  const corridors = await listCorridors(db, auth.companyId, viewer, timeZone)
  const enabled = await countEnabledCorridors(db, auth.companyId)
  const allowed = allowedCorridorSources(config.trafficSource, Boolean(config.googleMapsApiKey))
  const lastUpdated = corridors
    .map(c => c.latest?.recordedAt.getTime() ?? 0)
    .reduce((a, b) => Math.max(a, b), 0)

  return {
    corridors,
    lastUpdated: lastUpdated ? new Date(lastUpdated).toISOString() : null,
    intervalMinutes: effectiveCorridorIntervalMinutes(enabled, config.schedule),
    checkingNow: isWithinActiveHours(new Date(), config.schedule, timeZone),
    activeStartHour: config.schedule.activeStartHour,
    activeEndHour: config.schedule.activeEndHour,
    googleReady: allowed.google,
    /** The dispatcher's setting: CHOOSE, SENSORS or GOOGLE. */
    trafficSource: config.trafficSource,
    sensorsAllowed: allowed.sensors,
    /** Dispatchers may run one check outside the schedule. */
    canCheckNow: viewer.isAdmin,
  }
})
