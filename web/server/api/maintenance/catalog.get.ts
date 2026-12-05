import { maintenanceCatalogPayload } from '#shared/utils/maintenance'

/**
 * Every part of the truck a driver can inspect, the defects to pick from for
 * each, and where on the truck it can be. The phone draws its inspection
 * from this, so a new part added here reaches every phone without an update.
 */
export default defineEventHandler(async (event) => {
  await requireAuth(event)
  setHeader(event, 'Cache-Control', 'private, max-age=300')
  return maintenanceCatalogPayload()
})
