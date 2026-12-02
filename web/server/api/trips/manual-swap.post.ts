import { z } from 'zod'
import { recordManualSwap } from '../../services/movements'
import { syncTodayTimeCardQuietly } from '../../services/time-cards'
import { requireDriver } from '../../utils/session'
import { CONTAINER_TYPES, EQUIPMENT_TYPES } from '#shared/utils/domain'

const box = z.object({
  containerNumber: z.string().trim().min(1, 'Enter a container number.').max(20),
  containerType: z.enum(CONTAINER_TYPES),
  equipmentType: z.enum(EQUIPMENT_TYPES).optional(),
  chassisNumber: z.string().trim().max(20).optional(),
})

const schema = z.object({
  /** The empty brought in: where it came from and when it left there. */
  empty: box.extend({
    originLocationId: z.string().uuid('Select where the empty came from.'),
    pickedUpAt: z.coerce.date(),
  }),
  /** The load taken out: where it went, when it got there, and its seal. */
  load: box.extend({
    sealNumber: z.string().trim().max(40).nullish(),
    destinationLocationId: z.string().uuid('Select where the load went.'),
    droppedOffAt: z.coerce.date(),
  }),
  /** The customer stop where the two were swapped, and when. */
  swapLocationId: z.string().uuid('Select where the swap happened.'),
  swappedAt: z.coerce.date(),
  customer: z.string().trim().max(120).nullish(),
  notes: z.string().trim().max(2000).nullish(),
  resolvesGap: z.object({
    priorTripId: z.string().uuid(),
    nextTripId: z.string().uuid(),
  }).nullish(),
})

/**
 * Record a customer swap the driver ran without the app: one form, written
 * as the empty-in and load-out trips a live swap leaves behind, paired.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const body = await readValidatedJson(event, schema)
  const db = useDb()

  const shared = { kind: 'CONTAINER' as const, customer: body.customer, notes: body.notes }
  const result = await recordManualSwap(db, auth, {
    empty: {
      ...shared,
      containerNumber: body.empty.containerNumber,
      containerType: body.empty.containerType,
      equipmentType: body.empty.equipmentType,
      chassisNumber: body.empty.chassisNumber,
      isLoaded: false,
      originLocationId: body.empty.originLocationId,
      destinationLocationId: body.swapLocationId,
      pickedUpAt: body.empty.pickedUpAt,
      droppedOffAt: body.swappedAt,
      resolvesGap: body.resolvesGap,
    },
    load: {
      ...shared,
      containerNumber: body.load.containerNumber,
      containerType: body.load.containerType,
      equipmentType: body.load.equipmentType,
      chassisNumber: body.load.chassisNumber,
      isLoaded: true,
      sealNumber: body.load.sealNumber,
      originLocationId: body.swapLocationId,
      destinationLocationId: body.load.destinationLocationId,
      pickedUpAt: body.swappedAt,
      droppedOffAt: body.load.droppedOffAt,
    },
  })

  afterResponse(event, 'time-card', async () => {
    for (const at of [body.empty.pickedUpAt, body.swappedAt, body.load.droppedOffAt]) {
      await syncTodayTimeCardQuietly(db, auth, at)
    }
  })

  return result
})
