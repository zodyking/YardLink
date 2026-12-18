import { z } from 'zod'
import { retakeFuelReceiptPhoto } from '../../../services/fuel-receipts'
import { requireDriver } from '../../../utils/session'

const schema = z.object({
  dataUrl: z.string().min(32).max(36_000_000),
  /** The phone's document scanner already cut the receipt out. */
  cropped: z.boolean().optional(),
})

/** Retake: a new photo for a saved receipt. The amounts it holds don't change. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const id = getRouterParam(event, 'id')
  if (!id) throw createError({ statusCode: 400, statusMessage: 'Receipt id is required.' })
  const body = await readValidatedJson(event, schema)
  const receipt = await retakeFuelReceiptPhoto(useDb(), auth.companyId, auth.driverId, id, body)
  if (!receipt) throw createError({ statusCode: 404, statusMessage: 'Receipt not found.' })
  return { receipt }
})
