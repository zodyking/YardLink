import { z } from 'zod'
import { linkChassisToContainer } from '../../../services/equipment-moves'
import { requireAuth } from '../../../utils/session'

const schema = z.object({
  eventId: z.string().uuid('An idempotency key is required.'),
  chassisNumber: z.string().trim().min(1, 'Enter a chassis number.').max(20),
  /** Take the chassis off another container first. */
  releaseHeldChassis: z.boolean().optional(),
})

/** Put a parked container back on its chassis, recorded as a correction. */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id) {
    throw createError({ statusCode: 400, statusMessage: 'Container id is required.' })
  }
  const body = await readValidatedJson(event, schema)
  return linkChassisToContainer(useDb(), auth, {
    eventId: body.eventId,
    containerId: id,
    chassisNumber: body.chassisNumber,
    releaseHeldChassis: body.releaseHeldChassis,
  })
})
