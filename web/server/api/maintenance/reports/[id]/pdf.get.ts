import { and, eq } from 'drizzle-orm'
import { companies, maintenancePhotos } from '../../../../database/schema'
import { loadMaintenanceDetail, maintenanceScope } from '../../../../services/maintenance'
import { buildMaintenancePdf, maintenancePdfFileName } from '../../../../services/maintenance-pdf'
import { useObjectStorage } from '../../../../services/storage'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The ticket as a printable PDF, photos included. `?download=1` saves instead of opening. */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id || !UUID_RE.test(id)) throw createError({ statusCode: 400, statusMessage: 'Report id is required.' })

  const db = useDb()
  const detail = await loadMaintenanceDetail(db, maintenanceScope(auth), id)
  if (!detail) throw createError({ statusCode: 404, statusMessage: 'Report not found.' })

  const [company] = await db
    .select({ usdotNumber: companies.usdotNumber })
    .from(companies)
    .where(eq(companies.id, auth.companyId))
    .limit(1)

  // Only this report's photos can be drawn, whatever ids the detail names.
  const photos = await db
    .select({ id: maintenancePhotos.id, storageKey: maintenancePhotos.storageKey, mimeType: maintenancePhotos.mimeType })
    .from(maintenancePhotos)
    .where(and(eq(maintenancePhotos.reportId, detail.report.id), eq(maintenancePhotos.companyId, auth.companyId)))
  const byId = new Map(photos.map(p => [p.id, p]))
  const storage = useObjectStorage()

  try {
    const bytes = await buildMaintenancePdf({
      report: detail.report,
      defects: detail.defects,
      updates: detail.updates,
      reportPhotoIds: detail.reportPhotoIds,
      companyName: detail.companyName,
      usdotNumber: company?.usdotNumber ?? null,
      timeZone: detail.timeZone,
    }, async (photoId) => {
      const photo = byId.get(photoId)
      if (!photo) return null
      return { bytes: await storage.get(photo.storageKey), mimeType: photo.mimeType }
    })

    const fileName = maintenancePdfFileName(detail.report.number, detail.report.inspectedAt)
    const download = getQuery(event).download === '1'
    setHeader(event, 'Content-Type', 'application/pdf')
    setHeader(event, 'Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${fileName}"`)
    setHeader(event, 'Cache-Control', 'private, no-store')
    return Buffer.from(bytes)
  }
  catch (err) {
    if (err && typeof err === 'object' && 'statusCode' in err) throw err
    console.error('[maintenance] pdf failed', err)
    throw createError({ statusCode: 500, statusMessage: 'Could not build the maintenance PDF.' })
  }
})
