import { loadRoutingConfig, routingInputSchema, saveRoutingConfig, summarizeRouting } from '../../utils/routing-settings'
import { requireAdmin } from '../../utils/session'

/**
 * Settings → Routing and traffic: the Google Maps key, where Valhalla runs,
 * the truck profile Valhalla routes with, and how often corridors are
 * checked. A new truck profile rebuilds each corridor's route (in Valhalla,
 * free) on its next check.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireAdmin(event)
  const body = await readValidatedJson(event, routingInputSchema)
  const db = useDb()
  await saveRoutingConfig(db, auth.companyId, body)
  return { ok: true, routing: await summarizeRouting(db, await loadRoutingConfig(db, { fresh: true })) }
})
