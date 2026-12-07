import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { locations } from '../../database/schema'
import { assertTenant, requireAuth } from '../../utils/session'
import { normalizeAddress } from '../../services/geocoding'
import { placeSite } from '../../services/site-placement'
import { LOCATION_TYPES } from '#shared/utils/domain'
import { isValidPhone, toE164 } from '#shared/utils/phone'
import { isPlacedPin } from '#shared/utils/geo'
import { normalizeCityState } from '#shared/utils/us-address'

const usPhone = z.string().trim().max(40).nullish().refine(
  value => !value || isValidPhone(value),
  'Enter a 10-digit United States phone number.',
)

const schema = z.object({
  arrivalRadiusM: z.coerce.number().int().min(40, 'A site is at least 40 metres across.').max(2000).optional(),
  name: z.string().trim().min(1, 'Give the location a name.').max(160).optional(),
  type: z.enum(LOCATION_TYPES).optional(),
  addressLine1: z.string().trim().max(200).nullish(),
  city: z.string().trim().max(120).nullish(),
  state: z.string().trim().max(60).nullish(),
  postalCode: z.string().trim().max(20).nullish(),
  latitude: z.number().min(-90).max(90).nullish(),
  longitude: z.number().min(-180).max(180).nullish(),
  mainPhone: usPhone,
  contactName: z.string().trim().max(120).nullish(),
  contactPhone: usPhone,
  shipcsxTerminal: z.string().trim().max(120).nullish(),
}).refine(body => Object.values(body).some(value => value !== undefined), {
  message: 'Nothing to update.',
})

/** Update location details, its point, or how far out counts as arrived. */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id) {
    throw createError({ statusCode: 400, statusMessage: 'Location id is required.' })
  }

  const body = await readValidatedJson(event, schema)
  const db = useDb()
  const [location] = await db.select().from(locations).where(eq(locations.id, id)).limit(1)
  assertTenant(auth, location, 'Location')
  if (location!.deletedAt) {
    throw createError({ statusCode: 404, statusMessage: 'Location not found.' })
  }
  if (location!.isUncategorized && (body.name || body.type)) {
    throw createError({ statusCode: 409, statusMessage: 'Uncategorized cannot be renamed.' })
  }

  const touchesPlace = body.city !== undefined || body.state !== undefined || body.postalCode !== undefined
  const place = normalizeCityState({
    city: body.city !== undefined ? body.city : location!.city,
    state: body.state !== undefined ? body.state : location!.state,
    postalCode: body.postalCode !== undefined ? body.postalCode : location!.postalCode,
  })
  const nextAddress = {
    addressLine1: body.addressLine1 ?? location!.addressLine1,
    city: touchesPlace ? place.city : location!.city,
    state: touchesPlace ? place.state : location!.state,
    postalCode: body.postalCode ?? location!.postalCode,
  }

  // A new address re-sizes the circle, and re-places the pin unless the request
  // brings its own point. A site that never had a pin is placed from its address.
  const addressChanged = normalizeAddress(nextAddress) !== (location!.normalizedAddress ?? '')
  const bringsPin = body.latitude !== undefined || body.longitude !== undefined
  const unpinned = !bringsPin && !isPlacedPin(location!.latitude, location!.longitude)
  const found = addressChanged || unpinned
    ? await placeSite(body.type ?? location!.type, nextAddress)
    : null

  const [updated] = await db
    .update(locations)
    .set({
      ...(body.name ? { name: body.name } : {}),
      ...(body.type ? { type: body.type } : {}),
      ...(body.addressLine1 !== undefined ? { addressLine1: body.addressLine1 ?? null } : {}),
      // Any change to the city, state or ZIP saves the tidied city and state.
      ...(touchesPlace ? { city: place.city, state: place.state } : {}),
      ...(body.postalCode !== undefined ? { postalCode: body.postalCode ?? null } : {}),
      ...(found ? { latitude: String(found.latitude), longitude: String(found.longitude) } : {}),
      ...(body.latitude !== undefined ? { latitude: body.latitude == null ? null : String(body.latitude) } : {}),
      ...(body.longitude !== undefined ? { longitude: body.longitude == null ? null : String(body.longitude) } : {}),
      ...(body.mainPhone !== undefined ? { mainPhone: body.mainPhone ? toE164(body.mainPhone) : null } : {}),
      ...(body.contactName !== undefined ? { contactName: body.contactName ?? null } : {}),
      ...(body.contactPhone !== undefined ? { contactPhone: body.contactPhone ? toE164(body.contactPhone) : null } : {}),
      ...(body.shipcsxTerminal !== undefined ? { shipcsxTerminal: body.shipcsxTerminal ?? null } : {}),
      ...(found && addressChanged ? { arrivalRadiusM: found.arrivalRadiusM } : {}),
      ...(body.arrivalRadiusM !== undefined ? { arrivalRadiusM: body.arrivalRadiusM } : {}),
      normalizedAddress: normalizeAddress(nextAddress),
      updatedAt: new Date(),
    })
    .where(eq(locations.id, id))
    .returning()

  return { ok: true, location: updated }
})
