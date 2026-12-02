import { CORRIDOR_TICK_MS } from '#shared/utils/traffic-corridors'
import { runDueCorridorChecks } from '../services/traffic-corridors'
import { DEFAULT_TASK_TIMEZONE } from '../services/tasks'
import { loadPrimaryCompany } from '../utils/company'

/**
 * In-process Corridor Watch checks. Wakes every minute and checks only the
 * corridors whose turn has come, at the interval worked out from Google's
 * free allowance (or the one an admin set). Everything is read fresh on each
 * tick, so changes in Settings need no restart.
 */
export default defineNitroPlugin((nitro) => {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      const db = useDb()
      const company = await loadPrimaryCompany(db)
      if (!company) return
      await runDueCorridorChecks(db, company.timezone || DEFAULT_TASK_TIMEZONE)
    }
    catch (error) {
      console.warn('[traffic-corridor-poll]', error instanceof Error ? error.message : error)
    }
    finally {
      running = false
    }
  }

  setTimeout(() => void tick(), 15_000)
  const timer = setInterval(() => void tick(), CORRIDOR_TICK_MS)
  nitro.hooks.hook('close', () => {
    clearInterval(timer)
  })
})
