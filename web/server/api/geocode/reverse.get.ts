import { z } from 'zod'
import { useGeocoder } from '../../services/geocoding'
import { requireAuth } from '../../utils/session'

const querySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
})

/** Name for a dropped pin. Proxied so phones and browsers never talk to Photon directly. */
export default defineEventHandler(async (event) => {
  await requireAuth(event)
  const query = readValidatedQuery(event, querySchema)
  return useGeocoder().reverse(query.lat, query.lon)
})
