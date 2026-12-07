import type { PDFFont, PDFImage, PDFPage, RGB } from 'pdf-lib'
import { clip, endPath, PDFDocument, popGraphicsState, pushGraphicsState, rectangle, rgb, StandardFonts } from 'pdf-lib'
import {
  DEFECT_STATUS_LABELS,
  type DefectStatus,
  formatMaintenanceMoment,
  INSPECTION_CATALOG,
  type MaintenanceSeverity,
  SEVERITY_LABELS,
  TICKET_STATUS_LABELS,
  type TicketStatus,
} from '#shared/utils/maintenance'

/**
 * The maintenance report as a printable PDF: a driver vehicle inspection
 * report on the first page (who, which truck, every area walked, the
 * driver's certification), then each defect with its photos and repair
 * history, then the full ticket timeline. Built from the same detail the
 * app shows, so the paper and the screen never disagree.
 *
 * Nothing here touches the database or Nitro: the caller passes the
 * report and a way to read each photo, so it can be rendered in tests.
 */

export interface MaintenancePdfInput {
  report: {
    number: string
    status: TicketStatus
    inspectionTypeLabel: string
    inspectedAt: string
    driverName: string
    tractorNumber: string | null
    chassisNumber: string | null
    containerNumber: string | null
    odometer: number | null
    locationText: string | null
    zonesChecked: string[]
    safeToOperate: boolean
    signatureName: string
    certifiedAt: string
    notes: string | null
    closedAt: string | null
  }
  defects: Array<{
    id: string
    number: number
    zoneId: string
    zoneLabel: string
    itemLabel: string
    position: string | null
    defect: string
    severity: MaintenanceSeverity
    notes: string | null
    status: DefectStatus
    reopenCount: number
    reportedPhotoIds: string[]
  }>
  updates: Array<{
    defectId: string | null
    defectNumber: number | null
    action: string
    actionLabel: string
    note: string | null
    actorName: string
    actorRole: string
    createdAt: string
    photoIds: string[]
  }>
  reportPhotoIds: string[]
  companyName: string | null
  usdotNumber?: string | null
  timeZone: string
}

export type PhotoLoader = (id: string) => Promise<{ bytes: Uint8Array, mimeType: string } | null>

/* ---------- Look ---------- */

const PAGE_W = 612
const PAGE_H = 792
const MARGIN = 40
const CONTENT_W = PAGE_W - MARGIN * 2
const FOOTER_H = 28

const NAVY = rgb(0x05 / 255, 0x25 / 255, 0x43 / 255)
const BLUE = rgb(0x00 / 255, 0x7D / 255, 0xE0 / 255)
const SKY = rgb(0x5D / 255, 0xAE / 255, 0xFE / 255)
const MIST = rgb(0xF2 / 255, 0xF7 / 255, 0xFA / 255)
const LINE = rgb(0xE0 / 255, 0xE6 / 255, 0xEA / 255)
const INK = rgb(0x39 / 255, 0x46 / 255, 0x4F / 255)
const MUTED = rgb(0x5F / 255, 0x6C / 255, 0x75 / 255)
const DANGER = rgb(0xB2 / 255, 0x3A / 255, 0x30 / 255)
const OK = rgb(0x1D / 255, 0x7A / 255, 0x4C / 255)
const WARN = rgb(0xAE / 255, 0x58 / 255, 0x08 / 255)
const AMBER = rgb(0xC8 / 255, 0x93 / 255, 0x10 / 255)
const WHITE = rgb(1, 1, 1)

const SEVERITY_COLOR: Record<MaintenanceSeverity, RGB> = { MINOR: AMBER, MAJOR: WARN, OOS: DANGER }
const STATUS_COLOR: Record<DefectStatus, RGB> = { OPEN: DANGER, IN_REPAIR: WARN, REPAIRED: BLUE, VERIFIED: OK }
const TICKET_COLOR: Record<TicketStatus, RGB> = { NO_DEFECTS: OK, OPEN: DANGER, IN_REPAIR: WARN, AWAITING_CHECK: BLUE, CLOSED: OK }

/* ---------- Text ---------- */

const PUNCTUATION: Record<string, string> = {
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '―': '-',
  '‘': '\'', '’': '\'', '“': '"', '”': '"', '…': '...', ' ': ' ',
  '•': '-', '→': '->', '−': '-',
}

/** Helvetica is WinAnsi: fold punctuation, drop emoji and anything else it cannot draw. */
export function pdfSafe(text: string | null | undefined): string {
  if (!text) return ''
  return text
    .replace(/[ ‐-―‘’“”•…→−]/g, ch => PUNCTUATION[ch] ?? ' ')
    .replace(/[^\x20-\x7E¡-ÿ\n]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = []
  for (const paragraph of pdfSafe(text).split('\n')) {
    const words = paragraph.split(' ').filter(Boolean)
    let line = ''
    for (const word of words) {
      const next = line ? `${line} ${word}` : word
      if (font.widthOfTextAtSize(next, size) <= width) {
        line = next
        continue
      }
      if (line) out.push(line)
      // A single word wider than the column is cut to fit.
      let rest = word
      while (font.widthOfTextAtSize(rest, size) > width && rest.length > 1) {
        let cut = rest.length - 1
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > width) cut--
        out.push(rest.slice(0, cut))
        rest = rest.slice(cut)
      }
      line = rest
    }
    if (line || !words.length) out.push(line)
  }
  return out
}

function fit(text: string, font: PDFFont, size: number, width: number): string {
  let value = pdfSafe(text)
  if (font.widthOfTextAtSize(value, size) <= width) return value
  while (value.length > 1 && font.widthOfTextAtSize(`${value}...`, size) > width) value = value.slice(0, -1)
  return `${value}...`
}

/** The largest size from `size` down to `min` at which the text fits; truncated below that. */
function fitSize(text: string, font: PDFFont, size: number, min: number, width: number): { text: string, size: number } {
  const safe = pdfSafe(text)
  for (let s = size; s >= min; s -= 0.5) {
    if (font.widthOfTextAtSize(safe, s) <= width) return { text: safe, size: s }
  }
  return { text: fit(safe, font, min, width), size: min }
}

/** Limits what is drawn next to a rectangle, so a photo can be cropped to its frame. */
function clipRect(x: number, y: number, w: number, h: number) {
  return [pushGraphicsState(), rectangle(x, y, w, h), clip(), endPath()]
}

function endClip() {
  return [popGraphicsState()]
}

/* ---------- Builder ---------- */

/**
 * One page in the usual case: a header, the facts, a table of defects with
 * where each repair stands, small photos, and the driver's signature. A
 * long report flows onto more pages rather than shrinking the text.
 */
export async function buildMaintenancePdf(input: MaintenancePdfInput, loadPhoto: PhotoLoader): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.setTitle(`Maintenance Report ${input.report.number}`)
  pdf.setSubject('Driver Vehicle Inspection Report and repair ticket')
  pdf.setAuthor(pdfSafe(input.report.driverName))
  pdf.setCreator('Yard Link')
  pdf.setCreationDate(new Date())

  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
  const italic = await pdf.embedFont(StandardFonts.HelveticaOblique)

  const r = input.report
  const tz = input.timeZone
  const when = (iso: string, year = true) => pdfSafe(formatMaintenanceMoment(iso, tz, year))

  async function image(id: string): Promise<PDFImage | null> {
    try {
      const photo = await loadPhoto(id)
      if (!photo) return null
      if (photo.mimeType === 'image/png') return await pdf.embedPng(photo.bytes)
      if (photo.mimeType === 'image/jpeg' || photo.mimeType === 'image/jpg') return await pdf.embedJpg(photo.bytes)
    }
    catch {
      return null
    }
    return null
  }

  let page!: PDFPage
  let y = 0
  const pages: PDFPage[] = []

  function newPage() {
    page = pdf.addPage([PAGE_W, PAGE_H])
    pages.push(page)
    if (pages.length > 1) {
      page.drawRectangle({ x: 0, y: PAGE_H - 30, width: PAGE_W, height: 30, color: NAVY })
      page.drawText(pdfSafe(`${r.number} - continued`), { x: MARGIN, y: PAGE_H - 19, size: 10, font: bold, color: WHITE })
      y = PAGE_H - 30 - 18
    }
  }

  /** Starts a new page when `height` more would run into the footer. */
  function ensure(height: number): boolean {
    if (y - height < MARGIN + FOOTER_H) {
      newPage()
      return true
    }
    return false
  }

  function text(value: string, x: number, at: number, size: number, f: PDFFont = font, color: RGB = INK) {
    const safe = pdfSafe(value)
    if (safe) page.drawText(safe, { x, y: at, size, font: f, color })
  }

  function label(value: string, x: number, at: number) {
    text(value.toUpperCase(), x, at, 6.5, bold, MUTED)
  }

  /** A small colored dot and a word, for severity and status cells. */
  function dotLabel(value: string, x: number, at: number, color: RGB, width: number) {
    page.drawCircle({ x: x + 3, y: at + 2.6, size: 2.6, color })
    const fitted = fitSize(value, bold, 7.5, 6, width - 9)
    text(fitted.text, x + 9, at, fitted.size, bold, color)
  }

  newPage()

  /* ---- Header ---- */
  const headerH = 64
  page.drawRectangle({ x: 0, y: PAGE_H - headerH, width: PAGE_W, height: headerH, color: NAVY })
  text(`${r.inspectionTypeLabel} - Maintenance report`.toUpperCase(), MARGIN, PAGE_H - 22, 7.5, bold, SKY)
  text(r.number, MARGIN, PAGE_H - 46, 22, bold, WHITE)

  const status = TICKET_STATUS_LABELS[r.status] ?? r.status
  const statusText = pdfSafe(status).toUpperCase()
  const statusW = bold.widthOfTextAtSize(statusText, 8.5) + 18
  page.drawRectangle({ x: PAGE_W - MARGIN - statusW, y: PAGE_H - 47, width: statusW, height: 18, color: TICKET_COLOR[r.status] ?? MUTED })
  text(statusText, PAGE_W - MARGIN - statusW + 9, PAGE_H - 41.5, 8.5, bold, WHITE)
  const company = [input.companyName, input.usdotNumber ? `USDOT ${input.usdotNumber}` : null].filter(Boolean).join('  -  ')
  if (company) {
    const c = fit(company, font, 8, 260)
    text(c, PAGE_W - MARGIN - font.widthOfTextAtSize(c, 8), PAGE_H - 22, 8, font, rgb(0.78, 0.86, 0.94))
  }
  y = PAGE_H - headerH - 14

  /* ---- Facts ---- */
  const facts: Array<[string, string]> = [
    ['Date and time', when(r.inspectedAt)],
    ['Driver', r.driverName],
    ['Truck', r.tractorNumber ?? '-'],
    ['Odometer', r.odometer != null ? `${r.odometer.toLocaleString('en-US')} mi` : '-'],
    ['Chassis', r.chassisNumber ?? '-'],
    ['Container', r.containerNumber ?? '-'],
    ['Location', r.locationText ?? '-'],
    ['Areas inspected', `${r.zonesChecked.length} of ${INSPECTION_CATALOG.filter(z => z.unit !== 'CONTAINER' || r.containerNumber).length}`],
  ]
  const colW = CONTENT_W / 4
  const factsH = 62
  page.drawRectangle({ x: MARGIN, y: y - factsH, width: CONTENT_W, height: factsH, color: MIST })
  facts.forEach(([name, value], i) => {
    const cx = MARGIN + 10 + (i % 4) * colW
    const cy = y - 14 - Math.floor(i / 4) * 27
    label(name, cx, cy)
    const v = fitSize(value, bold, 9.5, 7, colW - 16)
    text(v.text, cx, cy - 12, v.size, bold, NAVY)
  })
  y -= factsH + 12

  /* ---- Safety line ---- */
  const verified = input.defects.filter(d => d.status === 'VERIFIED').length
  const oos = input.defects.filter(d => d.severity === 'OOS' && d.status !== 'VERIFIED').length
  const safeNow = r.safeToOperate || (input.defects.length > 0 && verified === input.defects.length)
  const safeColor = safeNow ? OK : DANGER
  page.drawRectangle({ x: MARGIN, y: y - 24, width: 4, height: 24, color: safeColor })
  text(safeNow ? 'Safe to operate' : 'NOT safe to operate', MARGIN + 12, y - 10, 10.5, bold, safeColor)
  const safeDetail = input.defects.length === 0
    ? 'No defects found.'
    : `${verified} of ${input.defects.length} repairs checked by the driver${oos ? ` - ${oos} out-of-service ${oos === 1 ? 'defect' : 'defects'} open` : ''}.`
  text(safeDetail, MARGIN + 12, y - 21, 8, font, MUTED)
  y -= 38

  /* ---- Defect table ---- */
  const cols = [
    { title: '#', w: 20 },
    { title: 'Part', w: 140 },
    { title: 'Problem', w: 146 },
    { title: 'Severity', w: 62 },
    { title: 'Status', w: 88 },
    { title: 'Last update', w: 76 },
  ]
  const colX: number[] = []
  cols.reduce((x, c) => {
    colX.push(x)
    return x + c.w
  }, MARGIN)

  function tableHeader() {
    page.drawRectangle({ x: MARGIN, y: y - 16, width: CONTENT_W, height: 16, color: NAVY })
    cols.forEach((c, i) => text(c.title.toUpperCase(), colX[i]! + 5, y - 11, 6.8, bold, WHITE))
    y -= 16
  }

  if (input.defects.length) {
    tableHeader()
    input.defects.forEach((d, index) => {
      const part = wrap([d.itemLabel, d.position].filter(Boolean).join(' - '), bold, 8, cols[1]!.w - 10)
      const zone = fit(d.zoneLabel, font, 7, cols[1]!.w - 10)
      const problem = wrap(d.defect, font, 8, cols[2]!.w - 10)
      const note = d.notes ? wrap(`"${pdfSafe(d.notes)}"`, italic, 7.5, cols[2]!.w - 10).slice(0, 3) : []
      const last = [...input.updates].reverse().find(u => u.defectId === d.id && u.action !== 'REPORTED')
      const leftLines = part.length + 1
      const midLines = problem.length + note.length
      const rowH = Math.max(28, 10 + Math.max(leftLines, midLines) * 10)

      if (ensure(rowH + 2)) tableHeader()
      if (index % 2 === 1) page.drawRectangle({ x: MARGIN, y: y - rowH, width: CONTENT_W, height: rowH, color: MIST })
      page.drawRectangle({ x: MARGIN, y: y - rowH, width: 2.5, height: rowH, color: SEVERITY_COLOR[d.severity] })

      const top = y - 12
      text(String(d.number), colX[0]! + 6, top, 9, bold, NAVY)
      part.forEach((line, i) => text(line, colX[1]! + 5, top - i * 10, 8, bold, NAVY))
      text(zone, colX[1]! + 5, top - part.length * 10, 7, font, MUTED)
      problem.forEach((line, i) => text(line, colX[2]! + 5, top - i * 10, 8, font, INK))
      note.forEach((line, i) => text(line, colX[2]! + 5, top - (problem.length + i) * 10, 7.5, italic, MUTED))
      dotLabel(SEVERITY_LABELS[d.severity], colX[3]! + 5, top, SEVERITY_COLOR[d.severity], cols[3]!.w - 6)
      dotLabel(DEFECT_STATUS_LABELS[d.status], colX[4]! + 5, top, STATUS_COLOR[d.status], cols[4]!.w - 6)
      if (d.reopenCount > 0) text(`Sent back ${d.reopenCount}x`, colX[4]! + 14, top - 10, 6.8, font, DANGER)
      if (last) {
        text(fit(last.actionLabel, bold, 7.5, cols[5]!.w - 8), colX[5]! + 5, top, 7.5, bold, NAVY)
        text(fit(when(last.createdAt, false), font, 7, cols[5]!.w - 8), colX[5]! + 5, top - 10, 7, font, MUTED)
      }
      else {
        text('Reported', colX[5]! + 5, top, 7.5, bold, NAVY)
        text(fit(when(r.inspectedAt, false), font, 7, cols[5]!.w - 8), colX[5]! + 5, top - 10, 7, font, MUTED)
      }
      y -= rowH
      page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.4, color: LINE })
    })
    y -= 14
  }
  else {
    page.drawRectangle({ x: MARGIN, y: y - 34, width: CONTENT_W, height: 34, color: WHITE, borderColor: OK, borderWidth: 0.9 })
    text('No defects found', MARGIN + 12, y - 15, 10, bold, OK)
    text('Every area inspected is in good order.', MARGIN + 12, y - 27, 8, font, MUTED)
    y -= 48
  }

  /* ---- Notes ---- */
  if (r.notes) {
    const lines = wrap(r.notes, font, 8.5, CONTENT_W - 20).slice(0, 4)
    ensure(22 + lines.length * 11)
    label('Driver notes', MARGIN, y)
    lines.forEach((line, i) => text(line, MARGIN, y - 12 - i * 11, 8.5, font, INK))
    y -= 20 + lines.length * 11
  }

  /* ---- Photos ---- */
  const photoRefs: Array<{ id: string, caption: string }> = []
  for (const d of input.defects) {
    d.reportedPhotoIds.forEach(id => photoRefs.push({ id, caption: `#${d.number}` }))
    input.updates
      .filter(u => u.defectId === d.id && u.action !== 'REPORTED')
      .forEach(u => u.photoIds.forEach(id => photoRefs.push({ id, caption: `#${d.number} ${u.actionLabel}` })))
  }
  input.reportPhotoIds.forEach(id => photoRefs.push({ id, caption: 'Unit' }))
  if (photoRefs.length) {
    const thumbW = 80
    const thumbH = 60
    const gap = 10.4
    const perRow = Math.floor((CONTENT_W + gap) / (thumbW + gap))
    const refs = photoRefs.slice(0, perRow * 2)
    ensure(14 + thumbH + 14)
    label(photoRefs.length > refs.length ? `Photos (first ${refs.length} of ${photoRefs.length})` : 'Photos', MARGIN, y)
    y -= 8
    for (let i = 0; i < refs.length; i++) {
      if (i % perRow === 0) {
        if (i > 0) y -= thumbH + 16
        ensure(thumbH + 14)
      }
      const x = MARGIN + (i % perRow) * (thumbW + gap)
      const img = await image(refs[i]!.id)
      page.drawRectangle({ x, y: y - thumbH, width: thumbW, height: thumbH, color: MIST })
      if (img) {
        const scale = Math.max(thumbW / img.width, thumbH / img.height)
        const w = img.width * scale
        const h = img.height * scale
        // Crop to the frame by drawing inside a clipped area.
        page.pushOperators(...clipRect(x, y - thumbH, thumbW, thumbH))
        page.drawImage(img, { x: x + (thumbW - w) / 2, y: y - thumbH + (thumbH - h) / 2, width: w, height: h })
        page.pushOperators(...endClip())
      }
      text(fit(refs[i]!.caption, bold, 6.8, thumbW), x, y - thumbH - 9, 6.8, bold, MUTED)
    }
    y -= thumbH + 24
  }

  /* ---- Signatures ---- */
  ensure(64)
  const half = (CONTENT_W - 16) / 2
  page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.5, color: LINE })
  y -= 14
  label('Driver certification - 49 CFR 396.11', MARGIN, y)
  const driverLine = input.defects.length
    ? (r.safeToOperate ? 'Defects listed; certified safe to operate.' : 'Defects listed; certified NOT safe to operate.')
    : 'No defects that would affect safe operation.'
  text(driverLine, MARGIN, y - 11, 7.5, font, INK)
  text(r.signatureName, MARGIN, y - 30, 14, italic, NAVY)
  text(when(r.certifiedAt), MARGIN, y - 42, 7, font, MUTED)

  const rx = MARGIN + half + 16
  label('Repairs', rx, y)
  if (!input.defects.length) {
    text('No repairs needed.', rx, y - 11, 7.5, font, INK)
  }
  else if (verified === input.defects.length) {
    text('All repairs made and checked by the driver.', rx, y - 11, 7.5, bold, OK)
    if (r.closedAt) text(`Closed ${when(r.closedAt)}`, rx, y - 42, 7, font, MUTED)
  }
  else {
    wrap(`${input.defects.length - verified} of ${input.defects.length} repairs still open. Do not dispatch with an open out-of-service defect.`, font, 7.5, half)
      .slice(0, 2)
      .forEach((line, i) => text(line, rx, y - 11 - i * 9.5, 7.5, font, DANGER))
  }
  y -= 50

  /* ---- Footers ---- */
  const generated = when(new Date().toISOString())
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: MARGIN, y: MARGIN + 6 }, end: { x: PAGE_W - MARGIN, y: MARGIN + 6 }, thickness: 0.5, color: LINE })
    const left = pdfSafe(`${r.number} - ${input.companyName || 'Yard Link'} - generated ${generated}`)
    p.drawText(left, { x: MARGIN, y: MARGIN - 6, size: 7, font, color: MUTED })
    const right = `Page ${i + 1} of ${pages.length}`
    p.drawText(right, { x: PAGE_W - MARGIN - font.widthOfTextAtSize(right, 7), y: MARGIN - 6, size: 7, font, color: MUTED })
  })

  return pdf.save()
}

export function maintenancePdfFileName(number: string, inspectedAt: string): string {
  return `${number} ${inspectedAt.slice(0, 10)} Maintenance Report.pdf`
}
