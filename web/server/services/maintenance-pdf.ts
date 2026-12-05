import type { PDFFont, PDFImage, PDFPage, RGB } from 'pdf-lib'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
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

/* ---------- Builder ---------- */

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

  /* Photos are embedded once each, whatever page they land on. */
  const embedded = new Map<string, PDFImage | null>()
  async function image(id: string): Promise<PDFImage | null> {
    if (embedded.has(id)) return embedded.get(id)!
    let result: PDFImage | null = null
    try {
      const photo = await loadPhoto(id)
      if (photo) {
        if (photo.mimeType === 'image/png') result = await pdf.embedPng(photo.bytes)
        else if (photo.mimeType === 'image/jpeg' || photo.mimeType === 'image/jpg') result = await pdf.embedJpg(photo.bytes)
      }
    }
    catch {
      result = null
    }
    embedded.set(id, result)
    return result
  }

  let page!: PDFPage
  let y = 0
  const pages: PDFPage[] = []

  function newPage(continued: boolean) {
    page = pdf.addPage([PAGE_W, PAGE_H])
    pages.push(page)
    if (continued) {
      page.drawRectangle({ x: 0, y: PAGE_H - 34, width: PAGE_W, height: 34, color: NAVY })
      page.drawText(pdfSafe(`${r.number}  ·  ${r.inspectionTypeLabel}`), { x: MARGIN, y: PAGE_H - 22, size: 10, font: bold, color: WHITE })
      const right = fit(`${r.driverName} - ${when(r.inspectedAt)}`, font, 9, 260)
      page.drawText(right, { x: PAGE_W - MARGIN - font.widthOfTextAtSize(right, 9), y: PAGE_H - 22, size: 9, font, color: rgb(0.78, 0.86, 0.94) })
      y = PAGE_H - 34 - 22
    }
  }

  function ensure(height: number) {
    if (y - height < MARGIN + FOOTER_H) newPage(true)
  }

  function text(value: string, x: number, at: number, size: number, f: PDFFont = font, color: RGB = INK) {
    const safe = pdfSafe(value)
    if (safe) page.drawText(safe, { x, y: at, size, font: f, color })
  }

  function label(value: string, x: number, at: number) {
    text(value.toUpperCase(), x, at, 6.8, bold, MUTED)
  }

  function pill(value: string, x: number, at: number, color: RGB, size = 7.5, solid = false): number {
    const safe = pdfSafe(value).toUpperCase()
    const w = bold.widthOfTextAtSize(safe, size) + 12
    page.drawRectangle({
      x,
      y: at - 4,
      width: w,
      height: size + 7,
      color: solid ? color : WHITE,
      borderColor: color,
      borderWidth: solid ? 0 : 0.9,
      opacity: 1,
    })
    page.drawText(safe, { x: x + 6, y: at - 0.5, size, font: bold, color: solid ? WHITE : color })
    return w
  }

  function sectionTitle(value: string) {
    ensure(34)
    y -= 8
    text(value, MARGIN, y, 12, bold, NAVY)
    page.drawRectangle({ x: MARGIN, y: y - 6, width: 28, height: 2, color: BLUE })
    y -= 20
  }

  function check(x: number, at: number, color: RGB) {
    page.drawLine({ start: { x, y: at + 3.5 }, end: { x: x + 3, y: at + 0.5 }, thickness: 1.6, color })
    page.drawLine({ start: { x: x + 3, y: at + 0.5 }, end: { x: x + 8.5, y: at + 7.5 }, thickness: 1.6, color })
  }

  function cross(x: number, at: number, color: RGB) {
    page.drawLine({ start: { x, y: at }, end: { x: x + 7, y: at + 7 }, thickness: 1.6, color })
    page.drawLine({ start: { x, y: at + 7 }, end: { x: x + 7, y: at }, thickness: 1.6, color })
  }

  async function photoGrid(ids: string[]) {
    const images: PDFImage[] = []
    for (const id of ids) {
      const img = await image(id)
      if (img) images.push(img)
    }
    if (!images.length) return
    const gap = 10
    const cols = images.length === 1 ? 1 : 2
    const cellW = cols === 1 ? Math.min(CONTENT_W, 320) : (CONTENT_W - gap) / 2
    const maxH = cols === 1 ? 240 : 180
    for (let i = 0; i < images.length; i += cols) {
      const row = images.slice(i, i + cols)
      const sizes = row.map((img) => {
        const scale = Math.min(cellW / img.width, maxH / img.height)
        return { w: img.width * scale, h: img.height * scale }
      })
      const rowH = Math.max(...sizes.map(s => s.h))
      ensure(rowH + gap)
      row.forEach((img, j) => {
        const s = sizes[j]!
        const cellX = MARGIN + j * (cellW + gap)
        page.drawRectangle({ x: cellX, y: y - rowH, width: cellW, height: rowH, color: MIST })
        page.drawImage(img, { x: cellX + (cellW - s.w) / 2, y: y - rowH + (rowH - s.h) / 2, width: s.w, height: s.h })
        page.drawRectangle({ x: cellX, y: y - rowH, width: cellW, height: rowH, borderColor: LINE, borderWidth: 0.8 })
      })
      y -= rowH + gap
    }
  }

  /* ============ Page 1: the inspection report ============ */

  newPage(false)
  const bandH = 92
  page.drawRectangle({ x: 0, y: PAGE_H - bandH, width: PAGE_W, height: bandH, color: NAVY })
  page.drawRectangle({ x: 0, y: PAGE_H - bandH, width: PAGE_W, height: 3, color: BLUE })
  text('DRIVER VEHICLE INSPECTION REPORT', MARGIN, PAGE_H - 30, 8.5, bold, SKY)
  text(fit(input.companyName || 'Maintenance Report', bold, 19, 330), MARGIN, PAGE_H - 54, 19, bold, WHITE)
  const sub = [input.usdotNumber ? `USDOT ${input.usdotNumber}` : null, '49 CFR 396.11 / 396.12 / 392.7'].filter(Boolean).join('   ·   ')
  text(sub, MARGIN, PAGE_H - 72, 8, font, rgb(0.72, 0.82, 0.92))

  const numSize = 22
  const numW = bold.widthOfTextAtSize(r.number, numSize)
  text(r.number, PAGE_W - MARGIN - numW, PAGE_H - 50, numSize, bold, WHITE)
  const ticketLabel = TICKET_STATUS_LABELS[r.status]
  const tw = bold.widthOfTextAtSize(ticketLabel.toUpperCase(), 7.5) + 12
  pill(ticketLabel, PAGE_W - MARGIN - tw, PAGE_H - 72, TICKET_COLOR[r.status], 7.5, true)

  y = PAGE_H - bandH - 26

  // Facts grid: 4 columns, 2 rows.
  const facts: Array<[string, string]> = [
    ['Inspection', r.inspectionTypeLabel],
    ['Date and time', when(r.inspectedAt)],
    ['Driver', r.driverName],
    ['Odometer', r.odometer != null ? `${r.odometer.toLocaleString('en-US')} mi` : '-'],
    ['Tractor', r.tractorNumber || '-'],
    ['Chassis', r.chassisNumber || '-'],
    ['Container', r.containerNumber || '-'],
    ['Location', r.locationText || '-'],
  ]
  const colW = CONTENT_W / 4
  page.drawRectangle({ x: MARGIN, y: y - 72, width: CONTENT_W, height: 84, color: WHITE, borderColor: LINE, borderWidth: 0.8 })
  facts.forEach(([k, v], i) => {
    const cx = MARGIN + 12 + (i % 4) * colW
    const cy = y - 4 - Math.floor(i / 4) * 40
    label(k, cx, cy)
    const value = fitSize(v, bold, 10.5, 8, colW - 18)
    text(value.text, cx, cy - 15, value.size, bold, NAVY)
  })
  for (let i = 1; i < 4; i++) {
    page.drawLine({ start: { x: MARGIN + i * colW, y: y - 66 }, end: { x: MARGIN + i * colW, y: y + 6 }, thickness: 0.5, color: LINE })
  }
  page.drawLine({ start: { x: MARGIN + 8, y: y - 28 }, end: { x: MARGIN + CONTENT_W - 8, y: y - 28 }, thickness: 0.5, color: LINE })
  y -= 96

  // Summary tiles.
  const total = input.defects.length
  const oos = input.defects.filter(d => d.severity === 'OOS').length
  const open = input.defects.filter(d => d.status === 'OPEN' || d.status === 'IN_REPAIR').length
  const awaiting = input.defects.filter(d => d.status === 'REPAIRED').length
  const checked = input.defects.filter(d => d.status === 'VERIFIED').length
  const tiles: Array<[string, number, RGB]> = [
    ['Defects found', total, total ? NAVY : OK],
    ['Out of service', oos, oos ? DANGER : MUTED],
    ['Open / in shop', open, open ? WARN : MUTED],
    ['Awaiting check', awaiting, awaiting ? BLUE : MUTED],
    ['Fixed and checked', checked, checked ? OK : MUTED],
  ]
  const tileGap = 8
  const tileW = (CONTENT_W - tileGap * 4) / 5
  tiles.forEach(([k, v, color], i) => {
    const tx = MARGIN + i * (tileW + tileGap)
    page.drawRectangle({ x: tx, y: y - 44, width: tileW, height: 50, color: MIST })
    page.drawRectangle({ x: tx, y: y - 44, width: 3, height: 50, color })
    text(String(v), tx + 12, y - 20, 18, bold, color)
    label(k, tx + 12, y - 35)
  })
  y -= 66

  // Certification.
  const certH = 92
  const certColor = r.safeToOperate ? OK : DANGER
  page.drawRectangle({ x: MARGIN, y: y - certH, width: CONTENT_W, height: certH, color: WHITE, borderColor: LINE, borderWidth: 0.8 })
  page.drawRectangle({ x: MARGIN, y: y - certH, width: 4, height: certH, color: certColor })
  label('Driver certification', MARGIN + 16, y - 16)
  const condition = r.safeToOperate ? 'SAFE TO OPERATE' : 'NOT SAFE TO OPERATE'
  pill(condition, MARGIN + 16, y - 36, certColor, 9, true)
  const certText = total
    ? 'I inspected this vehicle and report the defects listed below, which could affect safe operation or result in mechanical breakdown.'
    : 'I inspected this vehicle and found no defect or deficiency that would affect safe operation or result in mechanical breakdown.'
  wrap(certText, font, 8, 300).forEach((line, i) => text(line, MARGIN + 16, y - 56 - i * 10, 8, font, INK))

  const sigX = MARGIN + CONTENT_W - 200
  text(fit(r.signatureName, italic, 17, 190), sigX, y - 50, 17, italic, NAVY)
  page.drawLine({ start: { x: sigX, y: y - 56 }, end: { x: sigX + 186, y: y - 56 }, thickness: 0.8, color: INK })
  label('Driver signature (signed in Yard Link)', sigX, y - 67)
  text(when(r.certifiedAt), sigX, y - 79, 8, font, MUTED)
  y -= certH + 14

  if (r.notes) {
    const lines = wrap(r.notes, font, 9, CONTENT_W - 24)
    const h = 22 + lines.length * 12
    ensure(h)
    page.drawRectangle({ x: MARGIN, y: y - h, width: CONTENT_W, height: h, color: MIST })
    label('Driver notes', MARGIN + 12, y - 13)
    lines.forEach((line, i) => text(line, MARGIN + 12, y - 27 - i * 12, 9, font, INK))
    y -= h + 12
  }

  // Areas inspected.
  sectionTitle('Areas inspected')
  const zones = INSPECTION_CATALOG.filter(z => z.unit !== 'CONTAINER' || r.containerNumber || r.zonesChecked.includes(z.id))
  const half = Math.ceil(zones.length / 2)
  const rowH = 17
  ensure(half * rowH + 6)
  const startY = y
  zones.forEach((zone, i) => {
    const col = i < half ? 0 : 1
    const row = i < half ? i : i - half
    const zx = MARGIN + col * (CONTENT_W / 2 + 6)
    const zy = startY - row * rowH
    const zoneDefects = input.defects.filter(d => d.zoneId === zone.id)
    const walked = r.zonesChecked.includes(zone.id)
    if (row % 2 === 0) page.drawRectangle({ x: zx - 4, y: zy - 5, width: CONTENT_W / 2 - 6, height: rowH, color: MIST })
    if (zoneDefects.length) cross(zx + 1, zy - 1, DANGER)
    else if (walked) check(zx, zy - 1, OK)
    else page.drawLine({ start: { x: zx + 1, y: zy + 2.5 }, end: { x: zx + 8, y: zy + 2.5 }, thickness: 1.4, color: LINE })
    text(fit(zone.label, font, 8.8, 170), zx + 16, zy, 8.8, font, walked || zoneDefects.length ? NAVY : MUTED)
    const status = zoneDefects.length
      ? `${zoneDefects.length} ${zoneDefects.length === 1 ? 'defect' : 'defects'}`
      : walked ? 'Satisfactory' : 'Not inspected'
    const sw = bold.widthOfTextAtSize(status, 7.5)
    text(status, zx + CONTENT_W / 2 - 16 - sw, zy, 7.5, bold, zoneDefects.length ? DANGER : walked ? OK : MUTED)
  })
  y = startY - half * rowH - 10

  // Defects table.
  if (input.defects.length) {
    sectionTitle('Defects reported')
    const cols = [
      { k: '#', w: 22 },
      { k: 'Part and position', w: 176 },
      { k: 'Defect', w: 158 },
      { k: 'Severity', w: 80 },
      { k: 'Status', w: CONTENT_W - 22 - 176 - 158 - 80 },
    ]
    ensure(22)
    page.drawRectangle({ x: MARGIN, y: y - 6, width: CONTENT_W, height: 18, color: NAVY })
    let cx = MARGIN + 6
    for (const c of cols) {
      text(c.k.toUpperCase(), cx, y, 6.8, bold, WHITE)
      cx += c.w
    }
    y -= 20
    input.defects.forEach((d, i) => {
      const part = wrap(`${d.itemLabel}${d.position ? ` - ${d.position}` : ''}`, bold, 8.4, cols[1]!.w - 8)
      const what = wrap(d.defect, font, 8.4, cols[2]!.w - 8)
      const lines = Math.max(part.length, what.length, 1)
      const h = 10 + lines * 10.5 + 10
      ensure(h)
      if (i % 2 === 1) page.drawRectangle({ x: MARGIN, y: y - h + 12, width: CONTENT_W, height: h, color: MIST })
      let x0 = MARGIN + 6
      text(String(d.number), x0, y - 2, 9, bold, NAVY)
      x0 += cols[0]!.w
      text(d.zoneLabel.toUpperCase(), x0, y - 2, 6.3, bold, MUTED)
      part.forEach((line, j) => text(line, x0, y - 13 - j * 10.5, 8.4, bold, NAVY))
      x0 += cols[1]!.w
      what.forEach((line, j) => text(line, x0, y - 2 - j * 10.5, 8.4, font, INK))
      x0 += cols[2]!.w
      pill(SEVERITY_LABELS[d.severity], x0, y - 2, SEVERITY_COLOR[d.severity], 6.5)
      x0 += cols[3]!.w
      pill(DEFECT_STATUS_LABELS[d.status].replace(', needs check', ''), x0, y - 2, STATUS_COLOR[d.status], 6.5, d.status === 'VERIFIED')
      y -= h
    })
    y -= 6
  }

  if (input.reportPhotoIds.length) {
    sectionTitle('Inspection photos')
    await photoGrid(input.reportPhotoIds)
  }

  /* ============ Each defect: photos and its own history ============ */

  for (const d of input.defects) {
    ensure(120)
    y -= 10
    page.drawRectangle({ x: MARGIN, y: y - 30, width: CONTENT_W, height: 40, color: MIST })
    page.drawRectangle({ x: MARGIN, y: y - 30, width: 4, height: 40, color: SEVERITY_COLOR[d.severity] })
    text(`#${d.number}`, MARGIN + 14, y - 8, 15, bold, NAVY)
    const head = `${d.zoneLabel}: ${d.itemLabel}${d.position ? ` - ${d.position}` : ''}`
    const title = fitSize(head, bold, 10.5, 8.5, CONTENT_W - 190)
    text(title.text, MARGIN + 50, y - 4, title.size, bold, NAVY)
    text(fit(d.defect, font, 9, CONTENT_W - 190), MARGIN + 50, y - 19, 9, font, INK)
    const sv = SEVERITY_LABELS[d.severity]
    const st = DEFECT_STATUS_LABELS[d.status]
    const stW = bold.widthOfTextAtSize(st.toUpperCase(), 6.8) + 12
    pill(st, PAGE_W - MARGIN - stW - 10, y - 4, STATUS_COLOR[d.status], 6.8, true)
    const svW = bold.widthOfTextAtSize(sv.toUpperCase(), 6.8) + 12
    pill(sv, PAGE_W - MARGIN - svW - 10, y - 20, SEVERITY_COLOR[d.severity], 6.8)
    y -= 44

    if (d.notes) {
      const lines = wrap(`"${pdfSafe(d.notes)}"`, italic, 9, CONTENT_W - 10)
      ensure(lines.length * 12 + 4)
      lines.forEach((line, i) => text(line, MARGIN + 4, y - i * 12, 9, italic, INK))
      y -= lines.length * 12 + 6
    }
    if (d.reopenCount) {
      ensure(14)
      text(`Sent back as "still needs work" ${d.reopenCount} ${d.reopenCount === 1 ? 'time' : 'times'}.`, MARGIN + 4, y, 8.5, bold, DANGER)
      y -= 14
    }

    if (d.reportedPhotoIds.length) {
      ensure(14)
      label('Damage as reported', MARGIN + 4, y)
      y -= 10
      await photoGrid(d.reportedPhotoIds)
    }

    const history = input.updates.filter(u => u.defectId === d.id)
    if (history.length) y -= 6
    for (const u of history) {
      const lines = u.note ? wrap(u.note, font, 8.6, CONTENT_W - 150) : []
      ensure(18 + lines.length * 11)
      page.drawCircle({ x: MARGIN + 8, y: y + 3, size: 3, color: STATUS_COLOR[(u.action === 'VERIFY' ? 'VERIFIED' : u.action === 'MARK_REPAIRED' ? 'REPAIRED' : u.action === 'START_REPAIR' ? 'IN_REPAIR' : 'OPEN') as DefectStatus] })
      text(u.actionLabel, MARGIN + 18, y, 8.8, bold, NAVY)
      const who = `${u.actorName}${u.actorRole === 'ADMIN' ? ' (dispatch)' : ''} - ${when(u.createdAt, false)}`
      text(fit(who, font, 8, 230), MARGIN + 110, y, 8, font, MUTED)
      y -= 12
      lines.forEach((line, i) => text(line, MARGIN + 110, y - i * 11, 8.6, font, INK))
      y -= lines.length * 11 + 4
      if (u.photoIds.length) {
        await photoGrid(u.photoIds)
        y -= 6
      }
    }
    y -= 4
  }

  /* ============ Ticket timeline and repair certification ============ */

  sectionTitle('Ticket history')
  for (const u of input.updates) {
    const subject = u.defectNumber != null ? `#${u.defectNumber} ${u.actionLabel}` : u.actionLabel
    const lines = u.note ? wrap(u.note, font, 8.4, CONTENT_W - 252 - 122) : []
    const h = Math.max(16, 6 + Math.max(1, lines.length) * 11)
    ensure(h)
    text(when(u.createdAt), MARGIN, y, 8, font, MUTED)
    text(fit(subject, bold, 8.6, 120), MARGIN + 130, y, 8.6, bold, NAVY)
    text(fit(`${u.actorName}${u.actorRole === 'ADMIN' ? ' (dispatch)' : ''}`, font, 8, 110), PAGE_W - MARGIN - 110, y, 8, font, INK)
    lines.forEach((line, i) => text(line, MARGIN + 252, y - i * 11, 8.4, font, INK))
    page.drawLine({ start: { x: MARGIN, y: y - h + 9 }, end: { x: PAGE_W - MARGIN, y: y - h + 9 }, thickness: 0.4, color: LINE })
    y -= h
  }

  if (input.defects.length) {
    ensure(70)
    y -= 12
    const verified = input.defects.every(d => d.status === 'VERIFIED')
    const boxH = 56
    page.drawRectangle({ x: MARGIN, y: y - boxH, width: CONTENT_W, height: boxH, color: WHITE, borderColor: verified ? OK : LINE, borderWidth: verified ? 1.2 : 0.8 })
    label('Repair certification', MARGIN + 12, y - 14)
    const certLine = verified
      ? `Every defect on this report was repaired and checked by the driver${r.closedAt ? ` (closed ${when(r.closedAt)})` : ''}.`
      : 'Repairs are not complete. This vehicle must not be dispatched with an open out-of-service defect.'
    wrap(certLine, bold, 9, CONTENT_W - 24).forEach((line, i) => text(line, MARGIN + 12, y - 30 - i * 12, 9, bold, verified ? OK : DANGER))
    y -= boxH + 8
  }

  /* ============ Footers ============ */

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
