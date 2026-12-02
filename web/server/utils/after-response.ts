import type { H3Event } from 'h3'

/**
 * Follow-up work (the time card, linking dispatch tasks) that runs after the
 * driver's answer is sent. The trip change is already saved, so a slow or
 * failing follow-up must not hold up the tap or turn it into an error.
 */
export function afterResponse(event: H3Event, label: string, work: () => Promise<unknown>): void {
  event.waitUntil(work().catch((error) => {
    console.warn(`[${label}] follow-up after the response failed`, error)
  }))
}
