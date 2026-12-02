/**
 * Which files belong to a trip. Files follow the container's service cycle:
 * a photo taken on the pickup is still there after the drop-off, and a later
 * cycle of the same container starts with a clean slate. A chassis' files
 * stay with it only for as long as it was under this trip.
 *
 * Two things also start a clean slate:
 * - A cycle that had already finished before the trip was created is not the
 *   trip's, whatever it is linked to; the trip's own window applies.
 * - A swap's loaded pickup is a new shipment. The box may have come to the
 *   customer earlier in the same cycle (an import that was unloaded and
 *   reloaded, or an empty dropped for loading), and that earlier paperwork
 *   is not this load's. Files start again from the swap pickup, for it and
 *   for the rest of the box's cycle.
 */
export interface DocumentWindow {
  from: Date
  to: Date | null
}

interface WindowTrip {
  createdAt: Date
  pickedUpAt: Date | null
  droppedOffAt: Date | null
  completedAt: Date | null
  status: string
}

interface WindowCycle {
  startedAt: Date
  completedAt: Date | null
}

const ENDED = new Set(['DROPPED_OFF', 'COMPLETED', 'CANCELLED', 'EXCEPTION'])

/**
 * The container's service cycle if it is the trip's, otherwise the trip
 * alone. `freshStart` is when the latest swap load pickup in the cycle (at or
 * before this trip) began; files start there if it is later.
 */
export function containerWindow(trip: WindowTrip, cycle: WindowCycle | null, freshStart: Date | null = null): DocumentWindow {
  const window = cycle && !(cycle.completedAt && cycle.completedAt < trip.createdAt)
    ? { from: cycle.startedAt, to: cycle.completedAt }
    : tripWindow(trip)
  if (freshStart && freshStart > window.from) return { from: freshStart, to: window.to }
  return window
}

/** From pickup (or creation) until the drop-off, still open while underway. */
export function tripWindow(trip: WindowTrip): DocumentWindow {
  const from = trip.pickedUpAt ?? trip.createdAt
  const end = trip.droppedOffAt ?? trip.completedAt
  return { from, to: ENDED.has(trip.status) ? end : null }
}

export function withinWindow(at: Date, window: DocumentWindow): boolean {
  if (at < window.from) return false
  return window.to === null || at <= window.to
}
