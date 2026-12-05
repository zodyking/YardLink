import { z } from 'zod'
import { listMaintenanceReports, maintenanceScope, newReportDefaults } from '../../../services/maintenance'

const schema = z.object({
  status: z.enum(['active', 'closed', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
})

/**
 * Tickets, newest first. A driver gets their own, plus what to fill in on a
 * new inspection; a dispatcher gets the whole company's.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const query = readValidatedQuery(event, schema)
  const db = useDb()
  const scope = maintenanceScope(auth)
  const reports = await listMaintenanceReports(db, scope, { status: query.status ?? 'all', limit: query.limit })
  const defaults = auth.role === 'DRIVER' && auth.driverId
    ? await newReportDefaults(db, auth as typeof auth & { driverId: string })
    : null
  return {
    reports,
    defaults,
    counts: {
      active: reports.filter(r => r.active).length,
      awaitingCheck: reports.filter(r => r.status === 'AWAITING_CHECK').length,
      outOfService: reports.filter(r => r.active && r.oosCount > 0).length,
    },
  }
})
