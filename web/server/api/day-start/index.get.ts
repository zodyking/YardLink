import { todayStart } from '../../services/day-starts'
import { requireDriver } from '../../utils/session'

/** Where the driver started today, or null until they say. Asked once per company day. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  return todayStart(useDb(), auth.companyId, auth.driverId)
})
