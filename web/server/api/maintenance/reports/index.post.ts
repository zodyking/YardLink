import { z } from 'zod'
import { INSPECTION_TYPES, MAINTENANCE_SEVERITIES } from '#shared/utils/maintenance'
import { createMaintenanceReport } from '../../../services/maintenance'
import { requireDriver } from '../../../utils/session'

const blank = (max: number) => z.string().trim().max(max).nullish().transform(v => v || null)

const defectSchema = z.object({
  itemId: z.string().min(3).max(80),
  position: blank(80),
  defect: z.string().trim().min(2, 'Describe the defect.').max(240),
  severity: z.enum(MAINTENANCE_SEVERITIES),
  notes: blank(1000),
  photoIds: z.array(z.string().uuid()).max(12).default([]),
})

const schema = z.object({
  /** Made by the phone, so a send that lost its answer can be retried safely. */
  id: z.string().uuid().optional(),
  inspectionType: z.enum(INSPECTION_TYPES),
  inspectedAt: z.string().datetime({ offset: true }).optional(),
  tractorNumber: blank(40),
  chassisNumber: blank(40),
  containerNumber: blank(40),
  odometer: z.number().int().min(0).max(9_999_999).nullish(),
  locationText: blank(200),
  latitude: z.number().min(-90).max(90).nullish(),
  longitude: z.number().min(-180).max(180).nullish(),
  zonesChecked: z.array(z.string().max(40)).max(40).default([]),
  safeToOperate: z.boolean(),
  signatureName: z.string().trim().min(2, 'Sign with your name.').max(120),
  notes: blank(2000),
  reportPhotoIds: z.array(z.string().uuid()).max(12).default([]),
  defects: z.array(defectSchema).max(80).default([]),
}).refine(body => body.tractorNumber || body.chassisNumber || body.containerNumber, {
  message: 'Enter the tractor or chassis number.',
  path: ['tractorNumber'],
})

/** File an inspection. With defects, it opens a ticket and tells dispatch. */
export default defineEventHandler(async (event) => {
  const auth = await requireDriver(event)
  const body = await readValidatedJson(event, schema)
  const detail = await createMaintenanceReport(useDb(), auth, {
    id: body.id,
    inspectionType: body.inspectionType,
    inspectedAt: body.inspectedAt ? new Date(body.inspectedAt) : new Date(),
    tractorNumber: body.tractorNumber?.toUpperCase() ?? null,
    chassisNumber: body.chassisNumber?.toUpperCase() ?? null,
    containerNumber: body.containerNumber?.toUpperCase() ?? null,
    odometer: body.odometer ?? null,
    locationText: body.locationText,
    latitude: body.latitude ?? null,
    longitude: body.longitude ?? null,
    zonesChecked: body.zonesChecked,
    safeToOperate: body.safeToOperate,
    signatureName: body.signatureName,
    notes: body.notes,
    reportPhotoIds: body.reportPhotoIds,
    defects: body.defects.map(d => ({
      itemId: d.itemId,
      position: d.position,
      defect: d.defect,
      severity: d.severity,
      notes: d.notes,
      photoIds: d.photoIds,
    })),
  })
  setResponseStatus(event, 201)
  return detail
})
