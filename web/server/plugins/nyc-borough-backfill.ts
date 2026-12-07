import { eq, isNull } from 'drizzle-orm'
import { boroughMailingCity, isUnplacedNewYorkCity, normalizeCityState, nycBorough } from '#shared/utils/us-address'
import { locations } from '../database/schema'
import { normalizeAddress, useGeocoder } from '../services/geocoding'

/** At most this many map lookups per boot, one a second, to stay polite to Photon. */
const MAX_LOOKUPS = 60

/**
 * Fixes locations saved before cities were tidied: "New York, New York"
 * becomes the borough ("Queens, NY"), or stays "New York, NY" in Manhattan.
 * The ZIP decides when there is one; otherwise the pin is looked up on the
 * map to find the borough and fill in the ZIP. Runs shortly after boot and
 * only touches rows that need it, so later boots do nothing.
 */
export default defineNitroPlugin(() => {
  setTimeout(async () => {
    try {
      const db = useDb()
      const rows = await db
        .select({
          id: locations.id,
          addressLine1: locations.addressLine1,
          city: locations.city,
          state: locations.state,
          postalCode: locations.postalCode,
          latitude: locations.latitude,
          longitude: locations.longitude,
        })
        .from(locations)
        .where(isNull(locations.deletedAt))

      let fixed = 0
      let lookups = 0
      for (const row of rows) {
        let next = normalizeCityState(row)
        let postalCode = row.postalCode

        if (isUnplacedNewYorkCity(next.city, next.state, postalCode) && row.latitude && row.longitude && lookups < MAX_LOOKUPS) {
          lookups++
          const found = await useGeocoder().reverse(Number(row.latitude), Number(row.longitude)).catch(() => null)
          const result = found?.result
          if (result) {
            postalCode = postalCode || result.postalCode
            const borough = nycBorough(result.city)
            next = borough ? { city: boroughMailingCity(borough), state: 'NY' } : normalizeCityState({ ...next, postalCode })
          }
          await new Promise(resolve => setTimeout(resolve, 1_100))
        }

        if (next.city === row.city && next.state === row.state && postalCode === row.postalCode) continue
        await db
          .update(locations)
          .set({
            city: next.city,
            state: next.state,
            postalCode,
            normalizedAddress: normalizeAddress({ addressLine1: row.addressLine1, city: next.city, state: next.state, postalCode }),
            updatedAt: new Date(),
          })
          .where(eq(locations.id, row.id))
        fixed++
      }
      if (fixed) console.info(`[nyc-boroughs] tidied the city and state on ${fixed} location(s).`)
    }
    catch (error) {
      console.warn('[nyc-boroughs] skipped:', error instanceof Error ? error.message : error)
    }
  }, 8_000)
})
