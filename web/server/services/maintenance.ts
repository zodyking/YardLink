import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import {
  availableDefectActions,
  DEFECT_ACTION_LABELS,
  DEFECT_STATUS_LABELS,
  type DefectAction,
  type DefectStatus,
  findInspectionItem,
  findInspectionZone,
  formatMaintenanceText,
  formatReportNumber,
  INSPECTION_TYPE_LABELS,
  type InspectionType,
  type MaintenanceSeverity,
  nextDefectStatus,
  positionAllowed,
  SEVERITY_LABELS,
  TICKET_STATUS_LABELS,
  type TicketStatus,
  ticketIsActive,
  ticketStatus,
  worstSeverity,
} from '#shared/utils/maintenance'
import {
  chassis,
  companies,
  containers,
  drivers,
  maintenanceDefects,
  maintenancePhotos,
  maintenanceReports,
  maintenanceUpdates,
} from '../database/schema'
import type { Database, DbExecutor } from '../utils/db'
import type { AuthContext } from '../utils/session'
import { dispatchThreadFor, postMessage } from './messages'
import { findActiveTrips } from './movements'
import { pushMessage } from './push'
import { assertUploadAllowed, buildStorageKey, useObjectStorage } from './storage'
import { companyTimezone } from './tasks'

/**
 * Maintenance reports: the driver's inspection (DVIR) and the repair ticket
 * each defect opens. See #shared/utils/maintenance for the parts catalog and
 * the rules a defect's status follows.
 *
 * Who sees what: a driver sees and acts on their own reports only; a
 * dispatcher (ADMIN) sees every report in the company. Both can move a
 * defect along (a driver who had a shop fix it can mark it repaired), and
 * both can check a repair or send it back, so a company without a shop
 * manager in Yard Link still closes tickets.
 */

const DATA_URL_RE = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/
const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic']

/** Whose reports a request may touch. */
export interface MaintenanceScope {
  companyId: string
  /** Set for a driver: only their own reports. Null for a dispatcher. */
  driverId: string | null
}

export function maintenanceScope(auth: AuthContext): MaintenanceScope {
  if (auth.role === 'ADMIN') return { companyId: auth.companyId, driverId: null }
  if (!auth.driverId) throw createError({ statusCode: 403, statusMessage: 'Driver access required.' })
  return { companyId: auth.companyId, driverId: auth.driverId }
}

/* ============================================================
   Photos
   ============================================================ */

/** Save one photo before the report or update it belongs to is sent. */
export async function uploadMaintenancePhoto(db: DbExecutor, auth: AuthContext, dataUrl: string): Promise<{ id: string }> {
  const match = DATA_URL_RE.exec(dataUrl)
  if (!match) throw createError({ statusCode: 422, statusMessage: 'The photo could not be read.' })
  const mimeType = match[1]!.toLowerCase()
  if (!PHOTO_MIME_TYPES.includes(mimeType)) {
    throw createError({ statusCode: 415, statusMessage: 'Only photos can be attached here.' })
  }
  const bytes = Buffer.from(match[2]!, 'base64')
  assertUploadAllowed(mimeType, bytes.byteLength)

  const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : mimeType === 'image/heic' ? 'heic' : 'jpg'
  const stored = await useObjectStorage().put(
    buildStorageKey(auth.companyId, 'maintenance', `photo.${ext}`),
    bytes,
    mimeType,
  )
  const [row] = await db
    .insert(maintenancePhotos)
    .values({
      companyId: auth.companyId,
      uploadedByUserId: auth.userId,
      storageKey: stored.key,
      mimeType,
      sizeBytes: stored.size,
    })
    .returning({ id: maintenancePhotos.id })
  return { id: row!.id }
}

/**
 * Attach photos this person uploaded and has not used yet. Every id must
 * match, or nothing is attached: a photo that never finished uploading is
 * an error the app can retry, not a silent gap in the record.
 */
async function attachPhotos(db: DbExecutor, auth: AuthContext, photoIds: readonly string[], target: {
  reportId: string
  defectId: string | null
  updateId: string | null
}) {
  const ids = [...new Set(photoIds)]
  if (!ids.length) return
  const attached = await db
    .update(maintenancePhotos)
    .set({ reportId: target.reportId, defectId: target.defectId, updateId: target.updateId })
    .where(and(
      inArray(maintenancePhotos.id, ids),
      eq(maintenancePhotos.companyId, auth.companyId),
      eq(maintenancePhotos.uploadedByUserId, auth.userId),
      isNull(maintenancePhotos.reportId),
    ))
    .returning({ id: maintenancePhotos.id })
  if (attached.length !== ids.length) {
    throw createError({ statusCode: 409, statusMessage: 'A photo did not finish uploading. Try sending again.' })
  }
}

/** The stored file behind a photo, if this person may see it. */
export async function loadMaintenancePhoto(db: DbExecutor, auth: AuthContext, photoId: string) {
  const scope = maintenanceScope(auth)
  const [row] = await db
    .select({
      storageKey: maintenancePhotos.storageKey,
      mimeType: maintenancePhotos.mimeType,
      reportId: maintenancePhotos.reportId,
      uploadedByUserId: maintenancePhotos.uploadedByUserId,
      driverId: maintenanceReports.driverId,
    })
    .from(maintenancePhotos)
    .leftJoin(maintenanceReports, eq(maintenanceReports.id, maintenancePhotos.reportId))
    .where(and(eq(maintenancePhotos.id, photoId), eq(maintenancePhotos.companyId, scope.companyId)))
    .limit(1)
  if (!row) return null
  // Not attached yet: only the person who took it.
  if (!row.reportId) return row.uploadedByUserId === auth.userId ? row : null
  if (scope.driverId && row.driverId !== scope.driverId) return null
  return row
}

/* ============================================================
   Creating a report
   ============================================================ */

export interface NewMaintenanceDefect {
  itemId: string
  position: string | null
  defect: string
  severity: MaintenanceSeverity
  notes: string | null
  photoIds: string[]
}

export interface NewMaintenanceReport {
  /** Client-made id: a retried send with the same id returns the saved report. */
  id?: string
  inspectionType: InspectionType
  inspectedAt: Date
  tractorNumber: string | null
  chassisNumber: string | null
  containerNumber: string | null
  odometer: number | null
  locationText: string | null
  latitude: number | null
  longitude: number | null
  zonesChecked: string[]
  safeToOperate: boolean
  signatureName: string
  notes: string | null
  reportPhotoIds: string[]
  defects: NewMaintenanceDefect[]
}

export async function createMaintenanceReport(
  db: Database,
  auth: AuthContext & { driverId: string },
  input: NewMaintenanceReport,
): Promise<MaintenanceDetail> {
  if (input.id) {
    const [existing] = await db
      .select({ id: maintenanceReports.id, driverId: maintenanceReports.driverId, companyId: maintenanceReports.companyId })
      .from(maintenanceReports)
      .where(eq(maintenanceReports.id, input.id))
      .limit(1)
    if (existing) {
      if (existing.companyId !== auth.companyId || existing.driverId !== auth.driverId) {
        throw createError({ statusCode: 409, statusMessage: 'That report id is already used.' })
      }
      return (await loadMaintenanceDetail(db, maintenanceScope(auth), existing.id))!
    }
  }

  // Check every defect against the catalog before anything is written.
  const defects = input.defects.map((d, index) => {
    const found = findInspectionItem(d.itemId)
    if (!found) {
      throw createError({ statusCode: 422, statusMessage: `Defect ${index + 1} names a part this server does not know. Update the app.` })
    }
    if (!positionAllowed(found.item, d.position)) {
      throw createError({ statusCode: 422, statusMessage: `Defect ${index + 1}: "${d.position}" is not a position on ${found.item.label}.` })
    }
    return { ...d, zone: found.zone, item: found.item, number: index + 1 }
  })

  if (input.safeToOperate && defects.some(d => d.severity === 'OOS')) {
    throw createError({
      statusCode: 422,
      statusMessage: 'An out-of-service defect is on this report, so it cannot be certified safe to operate.',
    })
  }

  const zonesChecked = [...new Set(input.zonesChecked.filter(id => findInspectionZone(id)))]
  for (const d of defects) if (!zonesChecked.includes(d.zone.id)) zonesChecked.push(d.zone.id)

  const status: TicketStatus = defects.length ? 'OPEN' : 'NO_DEFECTS'
  const now = new Date()

  const reportId = await db.transaction(async (tx) => {
    // One number at a time per company, so two drivers never get the same MR number.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`maintenance-seq:${auth.companyId}`}))`)
    const [counter] = await tx
      .select({ next: sql<number>`coalesce(max(${maintenanceReports.seq}), 0) + 1` })
      .from(maintenanceReports)
      .where(eq(maintenanceReports.companyId, auth.companyId))
    const next = Number(counter?.next ?? 1)

    const [report] = await tx
      .insert(maintenanceReports)
      .values({
        ...(input.id ? { id: input.id } : {}),
        companyId: auth.companyId,
        seq: next,
        driverId: auth.driverId,
        reportedByUserId: auth.userId,
        driverName: auth.fullName,
        inspectionType: input.inspectionType,
        inspectedAt: input.inspectedAt,
        tractorNumber: input.tractorNumber,
        chassisNumber: input.chassisNumber,
        containerNumber: input.containerNumber,
        odometer: input.odometer,
        locationText: input.locationText,
        latitude: input.latitude == null ? null : String(input.latitude),
        longitude: input.longitude == null ? null : String(input.longitude),
        zonesChecked,
        safeToOperate: input.safeToOperate,
        signatureName: input.signatureName,
        certifiedAt: now,
        notes: input.notes,
        status,
        closedAt: status === 'NO_DEFECTS' ? now : null,
      })
      .returning({ id: maintenanceReports.id })

    const [reported] = await tx
      .insert(maintenanceUpdates)
      .values({
        companyId: auth.companyId,
        reportId: report!.id,
        defectId: null,
        action: 'REPORTED',
        toStatus: status,
        note: defects.length ? `${defects.length} ${defects.length === 1 ? 'defect' : 'defects'} reported` : 'No defects found',
        actorUserId: auth.userId,
        actorName: auth.fullName,
        actorRole: auth.role,
        createdAt: now,
      })
      .returning({ id: maintenanceUpdates.id })

    await attachPhotos(tx, auth, input.reportPhotoIds, { reportId: report!.id, defectId: null, updateId: reported!.id })

    for (const d of defects) {
      const [defect] = await tx
        .insert(maintenanceDefects)
        .values({
          companyId: auth.companyId,
          reportId: report!.id,
          number: d.number,
          unit: d.zone.unit,
          zoneId: d.zone.id,
          itemId: d.item.id,
          zoneLabel: d.zone.label,
          itemLabel: d.item.label,
          position: d.position,
          defect: d.defect,
          severity: d.severity,
          notes: d.notes,
          status: 'OPEN',
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: maintenanceDefects.id })
      await attachPhotos(tx, auth, d.photoIds, { reportId: report!.id, defectId: defect!.id, updateId: reported!.id })
    }

    return report!.id
  })

  const detail = (await loadMaintenanceDetail(db, maintenanceScope(auth), reportId))!
  if (defects.length) await tellDispatch(db, auth, detail).catch(error => console.warn('[maintenance] dispatch notice failed', error))
  return detail
}

/** Defaults for a new inspection: the last tractor this driver used and the trip's equipment. */
export async function newReportDefaults(db: Database, auth: AuthContext & { driverId: string }) {
  const [last] = await db
    .select({ tractorNumber: maintenanceReports.tractorNumber, odometer: maintenanceReports.odometer })
    .from(maintenanceReports)
    .where(and(eq(maintenanceReports.driverId, auth.driverId), isNull(maintenanceReports.deletedAt)))
    .orderBy(desc(maintenanceReports.createdAt))
    .limit(1)

  let chassisNumber: string | null = null
  let containerNumber: string | null = null
  const [trip] = await findActiveTrips(db, auth.companyId, auth.driverId)
  if (trip?.chassisId) {
    const [row] = await db.select({ number: chassis.number }).from(chassis).where(eq(chassis.id, trip.chassisId)).limit(1)
    chassisNumber = row?.number ?? null
  }
  if (trip?.containerId) {
    const [row] = await db.select({ number: containers.number }).from(containers).where(eq(containers.id, trip.containerId)).limit(1)
    containerNumber = row?.number ?? null
  }

  return {
    tractorNumber: last?.tractorNumber ?? null,
    lastOdometer: last?.odometer ?? null,
    chassisNumber,
    containerNumber,
    signatureName: auth.fullName,
  }
}

/* ============================================================
   Reading reports
   ============================================================ */

export interface MaintenanceSummary {
  id: string
  number: string
  inspectionType: InspectionType
  inspectionTypeLabel: string
  inspectedAt: string
  driverName: string
  tractorNumber: string | null
  chassisNumber: string | null
  containerNumber: string | null
  status: TicketStatus
  statusLabel: string
  active: boolean
  safeToOperate: boolean
  defectCount: number
  openCount: number
  awaitingCheckCount: number
  oosCount: number
  worstSeverity: MaintenanceSeverity | null
  coverPhotoId: string | null
  updatedAt: string
}

export async function listMaintenanceReports(
  db: DbExecutor,
  scope: MaintenanceScope,
  filter: { status?: 'active' | 'closed' | 'all', limit?: number } = {},
): Promise<MaintenanceSummary[]> {
  const where = [eq(maintenanceReports.companyId, scope.companyId), isNull(maintenanceReports.deletedAt)]
  if (scope.driverId) where.push(eq(maintenanceReports.driverId, scope.driverId))
  if (filter.status === 'active') where.push(inArray(maintenanceReports.status, ['OPEN', 'IN_REPAIR', 'AWAITING_CHECK']))
  if (filter.status === 'closed') where.push(inArray(maintenanceReports.status, ['CLOSED', 'NO_DEFECTS']))

  const reports = await db
    .select()
    .from(maintenanceReports)
    .where(and(...where))
    .orderBy(desc(maintenanceReports.createdAt))
    .limit(Math.min(filter.limit ?? 200, 500))
  if (!reports.length) return []

  const ids = reports.map(r => r.id)
  const [defects, photos] = await Promise.all([
    db
      .select({ reportId: maintenanceDefects.reportId, status: maintenanceDefects.status, severity: maintenanceDefects.severity })
      .from(maintenanceDefects)
      .where(inArray(maintenanceDefects.reportId, ids)),
    db
      .select({ id: maintenancePhotos.id, reportId: maintenancePhotos.reportId })
      .from(maintenancePhotos)
      .where(inArray(maintenancePhotos.reportId, ids))
      .orderBy(asc(maintenancePhotos.createdAt)),
  ])

  return reports.map(r => summarize(
    r,
    defects.filter(d => d.reportId === r.id),
    photos.find(p => p.reportId === r.id)?.id ?? null,
  ))
}

/** A list row from a report, its defects' statuses and its first photo. */
function summarize(
  r: typeof maintenanceReports.$inferSelect,
  defects: ReadonlyArray<{ status: string, severity: string }>,
  coverPhotoId: string | null,
): MaintenanceSummary {
  const status = r.status as TicketStatus
  const unresolved = defects.filter(d => d.status !== 'VERIFIED')
  return {
    id: r.id,
    number: formatReportNumber(r.seq),
    inspectionType: r.inspectionType as InspectionType,
    inspectionTypeLabel: INSPECTION_TYPE_LABELS[r.inspectionType as InspectionType] ?? r.inspectionType,
    inspectedAt: r.inspectedAt.toISOString(),
    driverName: r.driverName,
    tractorNumber: r.tractorNumber,
    chassisNumber: r.chassisNumber,
    containerNumber: r.containerNumber,
    status,
    statusLabel: TICKET_STATUS_LABELS[status] ?? status,
    active: ticketIsActive(status),
    safeToOperate: r.safeToOperate,
    defectCount: defects.length,
    openCount: unresolved.length,
    awaitingCheckCount: defects.filter(d => d.status === 'REPAIRED').length,
    oosCount: unresolved.filter(d => d.severity === 'OOS').length,
    worstSeverity: worstSeverity(unresolved.map(d => d.severity as MaintenanceSeverity)),
    coverPhotoId,
    updatedAt: r.updatedAt.toISOString(),
  }
}

export interface MaintenanceDefectView {
  id: string
  number: number
  unit: string
  zoneId: string
  itemId: string
  zoneLabel: string
  itemLabel: string
  position: string | null
  defect: string
  severity: MaintenanceSeverity
  severityLabel: string
  notes: string | null
  status: DefectStatus
  statusLabel: string
  reopenCount: number
  repairedAt: string | null
  verifiedAt: string | null
  createdAt: string
  /** Every photo on this defect, oldest first: damage, then repairs. */
  photoIds: string[]
  /** The photos taken when it was reported. */
  reportedPhotoIds: string[]
  actions: Array<{ id: DefectAction, label: string }>
}

export interface MaintenanceUpdateView {
  id: string
  defectId: string | null
  defectNumber: number | null
  action: DefectAction | 'REPORTED'
  actionLabel: string
  fromStatus: string | null
  toStatus: string | null
  note: string | null
  actorName: string
  actorRole: string
  createdAt: string
  photoIds: string[]
}

export interface MaintenanceDetail {
  report: MaintenanceSummary & {
    seq: number
    odometer: number | null
    locationText: string | null
    latitude: number | null
    longitude: number | null
    zonesChecked: string[]
    signatureName: string
    certifiedAt: string
    notes: string | null
    closedAt: string | null
    createdAt: string
  }
  defects: MaintenanceDefectView[]
  updates: MaintenanceUpdateView[]
  reportPhotoIds: string[]
  timeZone: string
  companyName: string | null
  smsText: string
}

export async function loadMaintenanceDetail(db: DbExecutor, scope: MaintenanceScope, reportId: string): Promise<MaintenanceDetail | null> {
  const where = [
    eq(maintenanceReports.id, reportId),
    eq(maintenanceReports.companyId, scope.companyId),
    isNull(maintenanceReports.deletedAt),
  ]
  if (scope.driverId) where.push(eq(maintenanceReports.driverId, scope.driverId))
  const [r] = await db.select().from(maintenanceReports).where(and(...where)).limit(1)
  if (!r) return null

  const summary = await summaryFor(db, r)
  const [defects, updates, photos, timeZone, companyName] = await Promise.all([
    db.select().from(maintenanceDefects).where(eq(maintenanceDefects.reportId, r.id)).orderBy(asc(maintenanceDefects.number)),
    db.select().from(maintenanceUpdates).where(eq(maintenanceUpdates.reportId, r.id)).orderBy(asc(maintenanceUpdates.createdAt)),
    db
      .select({ id: maintenancePhotos.id, defectId: maintenancePhotos.defectId, updateId: maintenancePhotos.updateId })
      .from(maintenancePhotos)
      .where(eq(maintenancePhotos.reportId, r.id))
      .orderBy(asc(maintenancePhotos.createdAt)),
    companyTimezone(db, scope.companyId),
    loadCompanyName(db, scope.companyId),
  ])

  const reportedUpdateId = updates.find(u => u.action === 'REPORTED')?.id ?? null
  const numberOf = new Map(defects.map(d => [d.id, d.number]))

  const defectViews: MaintenanceDefectView[] = defects.map((d) => {
    const status = d.status as DefectStatus
    const mine = photos.filter(p => p.defectId === d.id)
    return {
      id: d.id,
      number: d.number,
      unit: d.unit,
      zoneId: d.zoneId,
      itemId: d.itemId,
      zoneLabel: d.zoneLabel,
      itemLabel: d.itemLabel,
      position: d.position,
      defect: d.defect,
      severity: d.severity as MaintenanceSeverity,
      severityLabel: SEVERITY_LABELS[d.severity as MaintenanceSeverity] ?? d.severity,
      notes: d.notes,
      status,
      statusLabel: DEFECT_STATUS_LABELS[status] ?? status,
      reopenCount: d.reopenCount,
      repairedAt: d.repairedAt?.toISOString() ?? null,
      verifiedAt: d.verifiedAt?.toISOString() ?? null,
      createdAt: d.createdAt.toISOString(),
      photoIds: mine.map(p => p.id),
      reportedPhotoIds: mine.filter(p => p.updateId === reportedUpdateId).map(p => p.id),
      actions: availableDefectActions(status).map(id => ({ id, label: DEFECT_ACTION_LABELS[id] })),
    }
  })

  const updateViews: MaintenanceUpdateView[] = updates.map(u => ({
    id: u.id,
    defectId: u.defectId,
    defectNumber: u.defectId ? (numberOf.get(u.defectId) ?? null) : null,
    action: u.action as DefectAction | 'REPORTED',
    actionLabel: u.action === 'REPORTED' ? 'Reported' : (DEFECT_ACTION_LABELS[u.action as DefectAction] ?? u.action),
    fromStatus: u.fromStatus,
    toStatus: u.toStatus,
    note: u.note,
    actorName: u.actorName,
    actorRole: u.actorRole,
    createdAt: u.createdAt.toISOString(),
    photoIds: photos.filter(p => p.updateId === u.id && (u.action !== 'REPORTED' || p.defectId == null)).map(p => p.id),
  }))

  const report = {
    ...summary,
    seq: r.seq,
    odometer: r.odometer,
    locationText: r.locationText,
    latitude: r.latitude == null ? null : Number(r.latitude),
    longitude: r.longitude == null ? null : Number(r.longitude),
    zonesChecked: r.zonesChecked ?? [],
    signatureName: r.signatureName,
    certifiedAt: r.certifiedAt.toISOString(),
    notes: r.notes,
    closedAt: r.closedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }

  const smsText = formatMaintenanceText({
    number: report.number,
    inspectionType: report.inspectionType,
    inspectedAt: report.inspectedAt,
    companyName,
    driverName: report.driverName,
    tractorNumber: report.tractorNumber,
    chassisNumber: report.chassisNumber,
    containerNumber: report.containerNumber,
    odometer: report.odometer,
    location: report.locationText,
    status: report.status,
    safeToOperate: report.safeToOperate,
    notes: report.notes,
    defects: defectViews.map(d => ({
      number: d.number,
      zoneLabel: d.zoneLabel,
      itemLabel: d.itemLabel,
      position: d.position,
      defect: d.defect,
      severity: d.severity,
      status: d.status,
      notes: d.notes,
      photoCount: d.photoIds.length,
    })),
    updates: updateViews.map(u => ({
      at: u.createdAt,
      actorName: u.actorName,
      defectNumber: u.defectNumber,
      action: u.action,
      note: u.note,
    })),
  }, timeZone)

  return {
    report,
    defects: defectViews,
    updates: updateViews,
    reportPhotoIds: photos.filter(p => p.defectId == null).map(p => p.id),
    timeZone,
    companyName,
    smsText,
  }
}

/** The list row for one report already loaded. */
async function summaryFor(db: DbExecutor, r: typeof maintenanceReports.$inferSelect): Promise<MaintenanceSummary> {
  const [defects, cover] = await Promise.all([
    db
      .select({ status: maintenanceDefects.status, severity: maintenanceDefects.severity })
      .from(maintenanceDefects)
      .where(eq(maintenanceDefects.reportId, r.id)),
    db
      .select({ id: maintenancePhotos.id })
      .from(maintenancePhotos)
      .where(eq(maintenancePhotos.reportId, r.id))
      .orderBy(asc(maintenancePhotos.createdAt))
      .limit(1),
  ])
  return summarize(r, defects, cover[0]?.id ?? null)
}

async function loadCompanyName(db: DbExecutor, companyId: string): Promise<string | null> {
  const [row] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, companyId)).limit(1)
  return row?.name ?? null
}

/* ============================================================
   Moving a defect along
   ============================================================ */

export interface MaintenanceUpdateInput {
  defectId: string | null
  action: DefectAction
  note: string | null
  photoIds: string[]
}

export async function applyMaintenanceUpdate(
  db: Database,
  auth: AuthContext,
  reportId: string,
  input: MaintenanceUpdateInput,
): Promise<MaintenanceDetail> {
  const scope = maintenanceScope(auth)
  const now = new Date()

  if (!input.defectId && input.action !== 'NOTE') {
    throw createError({ statusCode: 422, statusMessage: 'Pick the defect this is about.' })
  }
  if (input.action === 'NOTE' && !input.note && !input.photoIds.length) {
    throw createError({ statusCode: 422, statusMessage: 'Write a note or add a photo.' })
  }
  if (input.action === 'REOPEN' && !input.note) {
    throw createError({ statusCode: 422, statusMessage: 'Say what still needs work, so the shop knows.' })
  }

  type Change = { defectNumber: number, itemLabel: string, position: string | null, to: DefectStatus }

  const changed = await db.transaction(async (tx): Promise<Change | null> => {
    let change: Change | null = null
    const where = [
      eq(maintenanceReports.id, reportId),
      eq(maintenanceReports.companyId, scope.companyId),
      isNull(maintenanceReports.deletedAt),
    ]
    if (scope.driverId) where.push(eq(maintenanceReports.driverId, scope.driverId))
    const [report] = await tx.select({ id: maintenanceReports.id }).from(maintenanceReports).where(and(...where)).limit(1).for('update')
    if (!report) throw createError({ statusCode: 404, statusMessage: 'Report not found.' })

    let fromStatus: DefectStatus | null = null
    let toStatus: DefectStatus | null = null

    if (input.defectId) {
      const [defect] = await tx
        .select()
        .from(maintenanceDefects)
        .where(and(eq(maintenanceDefects.id, input.defectId), eq(maintenanceDefects.reportId, report.id)))
        .limit(1)
      if (!defect) throw createError({ statusCode: 404, statusMessage: 'Defect not found on this report.' })

      fromStatus = defect.status as DefectStatus
      toStatus = nextDefectStatus(fromStatus, input.action)
      if (!toStatus) {
        throw createError({
          statusCode: 409,
          statusMessage: `This defect is "${DEFECT_STATUS_LABELS[fromStatus]}", so it can't be marked "${DEFECT_ACTION_LABELS[input.action]}".`,
        })
      }

      if (toStatus !== fromStatus) {
        await tx
          .update(maintenanceDefects)
          .set({
            status: toStatus,
            updatedAt: now,
            ...(toStatus === 'REPAIRED' ? { repairedAt: now } : {}),
            ...(toStatus === 'VERIFIED' ? { verifiedAt: now } : {}),
            ...(input.action === 'REOPEN' ? { reopenCount: sql`${maintenanceDefects.reopenCount} + 1`, verifiedAt: null } : {}),
          })
          .where(eq(maintenanceDefects.id, defect.id))
        change = { defectNumber: defect.number, itemLabel: defect.itemLabel, position: defect.position, to: toStatus }
      }
    }

    const [update] = await tx
      .insert(maintenanceUpdates)
      .values({
        companyId: scope.companyId,
        reportId: report.id,
        defectId: input.defectId,
        action: input.action,
        fromStatus,
        toStatus,
        note: input.note,
        actorUserId: auth.userId,
        actorName: auth.fullName,
        actorRole: auth.role,
        createdAt: now,
      })
      .returning({ id: maintenanceUpdates.id })

    await attachPhotos(tx, auth, input.photoIds, { reportId: report.id, defectId: input.defectId, updateId: update!.id })

    // Roll the defects up into the ticket.
    const statuses = await tx
      .select({ status: maintenanceDefects.status })
      .from(maintenanceDefects)
      .where(eq(maintenanceDefects.reportId, report.id))
    const ticket = ticketStatus(statuses.map(s => s.status as DefectStatus))
    await tx
      .update(maintenanceReports)
      .set({
        status: ticket,
        updatedAt: now,
        closedAt: ticket === 'CLOSED' || ticket === 'NO_DEFECTS' ? now : null,
      })
      .where(eq(maintenanceReports.id, report.id))
    return change
  })

  const detail = (await loadMaintenanceDetail(db, scope, reportId))!
  if (changed) {
    await tellOtherSide(db, auth, detail, changed, input.note).catch(error => console.warn('[maintenance] notice failed', error))
  }
  return detail
}

/* ============================================================
   Notices in the driver's dispatch conversation
   ============================================================ */

async function driverUserIdFor(db: DbExecutor, reportId: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: drivers.userId })
    .from(maintenanceReports)
    .innerJoin(drivers, eq(drivers.id, maintenanceReports.driverId))
    .where(eq(maintenanceReports.id, reportId))
    .limit(1)
  return row?.userId ?? null
}

/** A new ticket with defects: posted by the driver to dispatch, with a push. */
async function tellDispatch(db: Database, auth: AuthContext, detail: MaintenanceDetail) {
  const r = detail.report
  const units = [r.tractorNumber && `Tractor ${r.tractorNumber}`, r.chassisNumber && `Chassis ${r.chassisNumber}`].filter(Boolean).join(' · ')
  const lines = [
    `🔧 Maintenance ticket ${r.number}: ${r.defectCount} ${r.defectCount === 1 ? 'defect' : 'defects'}${r.oosCount ? `, ${r.oosCount} out of service ⛔` : ''}`,
    units,
    ...detail.defects.slice(0, 6).map(d => `${d.number}. ${[d.itemLabel, d.position].filter(Boolean).join(' · ')}: ${d.defect}`),
    detail.defects.length > 6 ? `…and ${detail.defects.length - 6} more` : '',
    r.safeToOperate ? 'Driver says it is safe to operate.' : 'Driver says it is NOT safe to operate.',
  ].filter(Boolean)
  const thread = await dispatchThreadFor(db, auth.companyId, auth.userId)
  const body = lines.join('\n')
  await postMessage(db, { companyId: auth.companyId, threadId: thread.id, senderUserId: auth.userId, senderName: auth.fullName, body })
  await pushMessage(db, { thread, senderUserId: auth.userId, senderName: auth.fullName, body })
}

/** A defect moved: dispatch hears from the driver, the driver hears from dispatch. */
async function tellOtherSide(
  db: Database,
  auth: AuthContext,
  detail: MaintenanceDetail,
  changed: { defectNumber: number, itemLabel: string, position: string | null, to: DefectStatus },
  note: string | null,
) {
  const driverUserId = await driverUserIdFor(db, detail.report.id)
  if (!driverUserId) return
  const what = [changed.itemLabel, changed.position].filter(Boolean).join(' · ')
  const verb: Record<DefectStatus, string> = {
    OPEN: 'still needs work',
    IN_REPAIR: 'is in the shop',
    REPAIRED: 'was repaired. Check the repair in Tools → Maintenance',
    VERIFIED: 'was checked and is fixed',
  }
  const done = detail.report.status === 'CLOSED' ? `\n✅ ${detail.report.number} is closed: every repair checked.` : ''
  const body = `🔧 ${detail.report.number} #${changed.defectNumber} ${what} ${verb[changed.to]}.${note ? `\n"${note}"` : ''}${done}`
  const thread = await dispatchThreadFor(db, auth.companyId, driverUserId)
  await postMessage(db, { companyId: auth.companyId, threadId: thread.id, senderUserId: auth.userId, senderName: auth.fullName, body })
  await pushMessage(db, { thread, senderUserId: auth.userId, senderName: auth.fullName, body })
}
