<script setup lang="ts">
/**
 * Maintenance desk: every driver inspection and the repair ticket each one
 * opened. Dispatch puts a defect in the shop, marks it repaired with notes
 * and photos of the work, and the driver checks the repair from the phone.
 * Closed means every repair was checked.
 */
import type {
  DefectAction,
  DefectStatus,
  MaintenanceSeverity,
  TicketStatus,
} from '#shared/utils/maintenance'

definePageMeta({ layout: 'admin' })
useHead({ title: 'Maintenance · Dispatch' })

interface Summary {
  id: string
  number: string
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

interface DefectView {
  id: string
  number: number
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
  photoIds: string[]
  actions: Array<{ id: DefectAction, label: string }>
}

interface UpdateView {
  id: string
  defectId: string | null
  defectNumber: number | null
  action: string
  actionLabel: string
  note: string | null
  actorName: string
  actorRole: string
  createdAt: string
  photoIds: string[]
}

interface Detail {
  report: Summary & {
    odometer: number | null
    locationText: string | null
    signatureName: string
    certifiedAt: string
    notes: string | null
    zonesChecked: string[]
  }
  defects: DefectView[]
  updates: UpdateView[]
  reportPhotoIds: string[]
  smsText: string
}

const TICKET_CHIP: Record<TicketStatus, 'ok' | 'warn' | 'err' | 'transit' | 'idle'> = {
  NO_DEFECTS: 'ok',
  OPEN: 'err',
  IN_REPAIR: 'warn',
  AWAITING_CHECK: 'transit',
  CLOSED: 'ok',
}
const DEFECT_CHIP: Record<DefectStatus, 'ok' | 'warn' | 'err' | 'transit' | 'idle'> = {
  OPEN: 'err',
  IN_REPAIR: 'warn',
  REPAIRED: 'transit',
  VERIFIED: 'ok',
}

const filter = ref<'active' | 'closed' | 'all'>('active')
const search = ref('')
const selectedId = ref<string | null>(null)

const { data, status, error, refresh } = await useFetch('/api/maintenance/reports', {
  query: computed(() => ({ status: filter.value })),
})

const reports = computed(() => ((data.value?.reports ?? []) as Summary[]).filter((r) => {
  const q = search.value.trim().toLowerCase()
  if (!q) return true
  return [r.number, r.driverName, r.tractorNumber, r.chassisNumber, r.containerNumber]
    .some(v => v?.toLowerCase().includes(q))
}))
const counts = computed(() => data.value?.counts ?? { active: 0, awaitingCheck: 0, outOfService: 0 })

const detail = ref<Detail | null>(null)
const detailError = ref('')
const loadingDetail = ref(false)

async function open(id: string) {
  selectedId.value = id
  loadingDetail.value = true
  detailError.value = ''
  try {
    detail.value = await $fetch<Detail>(`/api/maintenance/reports/${id}`)
  }
  catch (err) {
    detailError.value = apiErrorMessage(err, 'Could not open that ticket.')
  }
  finally {
    loadingDetail.value = false
  }
}

watch(reports, (list) => {
  if (!selectedId.value && list.length && import.meta.client && window.innerWidth >= 1024) open(list[0]!.id)
}, { immediate: true })

function photoUrl(id: string) {
  return `/api/maintenance/photos/${id}`
}

function units(r: Summary) {
  return [
    r.tractorNumber ? `Tractor ${r.tractorNumber}` : null,
    r.chassisNumber ? `Chassis ${r.chassisNumber}` : null,
    r.containerNumber ? `Box ${r.containerNumber}` : null,
  ].filter(Boolean).join(' · ') || 'No unit numbers'
}

/* ---------- Acting on a defect ---------- */

const acting = ref<{ defect: DefectView | null, action: DefectAction } | null>(null)
const note = ref('')
const photos = ref<Array<{ id: string, preview: string }>>([])
const uploading = ref(0)
const busy = ref(false)
const actionError = ref('')

function startAction(defect: DefectView | null, action: DefectAction) {
  acting.value = { defect, action }
  note.value = ''
  photos.value = []
  actionError.value = ''
}

function closeAction() {
  if (busy.value) return
  acting.value = null
}

const ACTION_HELP: Record<DefectAction, string> = {
  START_REPAIR: 'The truck is with the shop. The driver is told it is being worked on.',
  MARK_REPAIRED: 'Say what was done and add a photo of the repair. The driver is asked to check it.',
  VERIFY: 'The repair was checked and it is fixed correctly.',
  REOPEN: 'Say what is still wrong. The defect goes back to open.',
  NOTE: 'A note or photos on the ticket. Nothing changes status.',
}

/** Shrink a photo to 2000px JPEG before it leaves the browser. */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('That file is not a photo.'))
      el.src = url
    })
    const scale = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.naturalWidth * scale)
    canvas.height = Math.round(img.naturalHeight * scale)
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.82)
  }
  finally {
    URL.revokeObjectURL(url)
  }
}

async function addPhotos(event: Event) {
  const input = event.target as HTMLInputElement
  const files = [...(input.files ?? [])].slice(0, 12 - photos.value.length)
  input.value = ''
  for (const file of files) {
    uploading.value++
    try {
      const dataUrl = await shrink(file)
      const saved = await $fetch<{ id: string }>('/api/maintenance/photos', { method: 'POST', body: { dataUrl } })
      photos.value.push({ id: saved.id, preview: dataUrl })
    }
    catch (err) {
      actionError.value = apiErrorMessage(err, 'A photo could not be uploaded.')
    }
    finally {
      uploading.value--
    }
  }
}

const sheetTitle = computed(() => {
  const a = acting.value
  if (!a) return ''
  if (!a.defect) return 'Note on the ticket'
  const label = a.action === 'NOTE' ? 'Note' : (a.defect.actions.find(x => x.id === a.action)?.label ?? 'Update')
  return `#${a.defect.number} · ${label}`
})

const needsNote = computed(() => acting.value?.action === 'REOPEN' || (acting.value?.action === 'NOTE' && !photos.value.length))

async function submitAction() {
  if (!acting.value || !detail.value || busy.value) return
  if (needsNote.value && !note.value.trim()) {
    actionError.value = acting.value.action === 'REOPEN' ? 'Say what still needs work.' : 'Write a note or add a photo.'
    return
  }
  busy.value = true
  actionError.value = ''
  try {
    detail.value = await $fetch<Detail>(`/api/maintenance/reports/${detail.value.report.id}/updates`, {
      method: 'POST',
      body: {
        defectId: acting.value.defect?.id ?? null,
        action: acting.value.action,
        note: note.value.trim() || null,
        photoIds: photos.value.map(p => p.id),
      },
    })
    acting.value = null
    await refresh()
  }
  catch (err) {
    actionError.value = apiErrorMessage(err, 'Could not save that.')
  }
  finally {
    busy.value = false
  }
}

/* ---------- Copy, PDF, photos ---------- */

const copied = ref(false)
async function copyText() {
  if (!detail.value) return
  await navigator.clipboard.writeText(detail.value.smsText)
  copied.value = true
  setTimeout(() => (copied.value = false), 2000)
}

const lightbox = ref<string | null>(null)
</script>

<template>
  <div>
    <div class="a-head">
      <div>
        <span class="eyebrow">Operations</span>
        <h1>Maintenance</h1>
        <p class="a-head-copy">
          Driver inspections and the repair tickets they open. Put a defect in the shop, mark it repaired with a photo of the work, and the driver checks the repair from the phone.
        </p>
      </div>
    </div>

    <div class="mt-tiles">
      <button
        type="button"
        class="mt-tile"
        :class="{ on: filter === 'active' }"
        @click="filter = 'active'"
      >
        <b>{{ counts.active }}</b>
        <span>Open tickets</span>
      </button>
      <div
        class="mt-tile"
        :class="{ alert: counts.outOfService > 0 }"
      >
        <b>{{ counts.outOfService }}</b>
        <span>With an out-of-service defect</span>
      </div>
      <div class="mt-tile info">
        <b>{{ counts.awaitingCheck }}</b>
        <span>Waiting for the driver's check</span>
      </div>
    </div>

    <div class="a-toolbar mt-toolbar">
      <div
        class="mt-seg"
        role="tablist"
      >
        <button
          v-for="f in (['active', 'closed', 'all'] as const)"
          :key="f"
          type="button"
          role="tab"
          :aria-selected="filter === f"
          :class="{ on: filter === f }"
          @click="filter = f; selectedId = null; detail = null"
        >
          {{ f === 'active' ? 'Open' : f === 'closed' ? 'Closed' : 'All' }}
        </button>
      </div>
      <label class="searchbar">
        <span class="sr-only">Search tickets</span>
        <span aria-hidden="true">⌕</span>
        <input
          v-model="search"
          type="search"
          placeholder="Ticket, driver, tractor, chassis…"
        >
      </label>
    </div>

    <div
      v-if="error"
      class="banner err"
      role="alert"
    >
      <span aria-hidden="true">✕</span>
      <span><b>Could not load tickets</b> {{ apiErrorMessage(error) }}</span>
      <button
        class="btn-ghost ml-auto"
        @click="refresh()"
      >
        Try again
      </button>
    </div>

    <div
      v-else
      class="mt-layout"
      :class="{ 'has-detail': Boolean(selectedId) }"
    >
      <section class="mt-list">
        <div
          v-if="status === 'pending' && !reports.length"
          class="card p-5"
        >
          <div class="h-4 w-1/2 animate-pulse rounded bg-[var(--color-paper-100)]" />
        </div>
        <EmptyState
          v-else-if="!reports.length"
          glyph="✓"
          :title="filter === 'active' ? 'No open tickets' : 'No tickets yet'"
          description="When a driver files an inspection with defects, the ticket shows up here."
        />
        <button
          v-for="r in reports"
          :key="r.id"
          type="button"
          class="mt-row card"
          :class="{ on: selectedId === r.id, oos: r.oosCount > 0 && r.active }"
          @click="open(r.id)"
        >
          <div class="mt-row-photo">
            <img
              v-if="r.coverPhotoId"
              :src="photoUrl(r.coverPhotoId)"
              alt=""
              loading="lazy"
            >
            <span
              v-else
              aria-hidden="true"
            >🔧</span>
          </div>
          <div class="mt-row-main">
            <div class="mt-row-top">
              <b class="mono">{{ r.number }}</b>
              <StatusChip
                :variant="TICKET_CHIP[r.status]"
                :label="r.statusLabel"
              />
            </div>
            <p class="mt-row-units">
              {{ units(r) }}
            </p>
            <p class="mt-row-meta">
              {{ r.driverName }} · {{ formatRelative(r.inspectedAt) }}
              <template v-if="r.defectCount">
                · {{ r.openCount }}/{{ r.defectCount }} open
              </template>
              <span
                v-if="r.oosCount && r.active"
                class="mt-oos"
              >{{ r.oosCount }} out of service</span>
            </p>
          </div>
        </button>
      </section>

      <section
        v-if="selectedId"
        class="mt-detail"
      >
        <button
          type="button"
          class="btn-ghost mt-back"
          @click="selectedId = null; detail = null"
        >
          ← All tickets
        </button>

        <div
          v-if="detailError"
          class="banner err"
          role="alert"
        >
          <span aria-hidden="true">✕</span><span>{{ detailError }}</span>
        </div>
        <div
          v-else-if="loadingDetail && !detail"
          class="card p-5"
        >
          <div class="h-4 w-1/3 animate-pulse rounded bg-[var(--color-paper-100)]" />
        </div>

        <template v-if="detail">
          <header class="mt-hero">
            <div>
              <span class="mt-hero-eyebrow">{{ detail.report.inspectionTypeLabel }}</span>
              <h2 class="mono">
                {{ detail.report.number }}
              </h2>
              <p>{{ units(detail.report) }}</p>
            </div>
            <StatusChip
              :variant="TICKET_CHIP[detail.report.status]"
              :label="detail.report.statusLabel"
            />
          </header>

          <dl class="mt-facts card">
            <div><dt>Driver</dt><dd>{{ detail.report.driverName }}</dd></div>
            <div><dt>Inspected</dt><dd>{{ formatDateTime(detail.report.inspectedAt) }}</dd></div>
            <div><dt>Odometer</dt><dd>{{ detail.report.odometer != null ? `${detail.report.odometer.toLocaleString()} mi` : '—' }}</dd></div>
            <div><dt>Location</dt><dd>{{ detail.report.locationText || '—' }}</dd></div>
            <div class="wide">
              <dt>Driver certified</dt>
              <dd :class="detail.report.safeToOperate ? 'ok' : 'err'">
                {{ detail.report.safeToOperate ? 'Safe to operate' : 'Not safe to operate' }}
                · signed “{{ detail.report.signatureName }}”
              </dd>
            </div>
            <div
              v-if="detail.report.notes"
              class="wide"
            >
              <dt>Driver notes</dt><dd>{{ detail.report.notes }}</dd>
            </div>
          </dl>

          <div class="mt-actions">
            <a
              class="btn-ghost"
              :href="`/api/maintenance/reports/${detail.report.id}/pdf`"
              target="_blank"
              rel="noopener"
            >
              <AppIcon
                name="documents"
                :size="18"
              /> PDF
            </a>
            <a
              class="btn-ghost"
              :href="`/api/maintenance/reports/${detail.report.id}/pdf?download=1`"
            >
              <AppIcon
                name="download"
                :size="18"
              /> Download
            </a>
            <button
              type="button"
              class="btn-ghost"
              @click="copyText"
            >
              {{ copied ? 'Copied ✓' : 'Copy as text' }}
            </button>
            <button
              type="button"
              class="btn-ghost"
              @click="startAction(null, 'NOTE')"
            >
              Add a note
            </button>
          </div>

          <div
            v-if="detail.reportPhotoIds.length"
            class="mt-photos"
          >
            <button
              v-for="p in detail.reportPhotoIds"
              :key="p"
              type="button"
              @click="lightbox = p"
            >
              <img
                :src="photoUrl(p)"
                alt="Inspection photo"
                loading="lazy"
              >
            </button>
          </div>

          <p
            v-if="!detail.defects.length"
            class="banner ok"
          >
            <span aria-hidden="true">✓</span><span>The driver found no defects on this inspection.</span>
          </p>

          <article
            v-for="d in detail.defects"
            :key="d.id"
            class="mt-defect card"
            :class="`sev-${d.severity.toLowerCase()}`"
          >
            <div class="mt-defect-head">
              <span class="mt-num">{{ d.number }}</span>
              <div class="mt-defect-title">
                <small>{{ d.zoneLabel }}</small>
                <b>{{ d.itemLabel }}<template v-if="d.position"> · {{ d.position }}</template></b>
                <p>{{ d.defect }}</p>
              </div>
              <div class="mt-defect-chips">
                <span class="mt-sev">{{ d.severityLabel }}</span>
                <StatusChip
                  :variant="DEFECT_CHIP[d.status]"
                  :label="d.statusLabel"
                />
              </div>
            </div>
            <p
              v-if="d.notes"
              class="mt-quote"
            >
              “{{ d.notes }}”
            </p>
            <p
              v-if="d.reopenCount"
              class="mt-reopen"
            >
              Sent back by the driver {{ d.reopenCount }} {{ d.reopenCount === 1 ? 'time' : 'times' }}.
            </p>
            <div
              v-if="d.photoIds.length"
              class="mt-photos"
            >
              <button
                v-for="p in d.photoIds"
                :key="p"
                type="button"
                @click="lightbox = p"
              >
                <img
                  :src="photoUrl(p)"
                  alt="Defect photo"
                  loading="lazy"
                >
              </button>
            </div>
            <ol class="mt-mini-timeline">
              <li
                v-for="u in detail.updates.filter(u => u.defectId === d.id)"
                :key="u.id"
              >
                <b>{{ u.actionLabel }}</b> · {{ u.actorName }} · {{ formatDateTime(u.createdAt) }}
                <span v-if="u.note"> — {{ u.note }}</span>
              </li>
            </ol>
            <div class="mt-defect-actions">
              <button
                v-for="a in d.actions.filter(a => a.id !== 'NOTE')"
                :key="a.id"
                type="button"
                :class="a.id === 'MARK_REPAIRED' || a.id === 'VERIFY' ? 'btn-primary-action' : 'btn-ghost'"
                @click="startAction(d, a.id)"
              >
                {{ a.label }}
              </button>
              <button
                type="button"
                class="btn-ghost"
                @click="startAction(d, 'NOTE')"
              >
                Note / photo
              </button>
            </div>
          </article>

          <h3 class="mt-h3">
            Ticket history
          </h3>
          <ol class="mt-timeline">
            <li
              v-for="u in detail.updates"
              :key="u.id"
            >
              <span class="mt-dot" />
              <div>
                <b>{{ u.defectNumber != null ? `#${u.defectNumber} ` : '' }}{{ u.actionLabel }}</b>
                <small>{{ u.actorName }}{{ u.actorRole === 'ADMIN' ? ' (dispatch)' : '' }} · {{ formatDateTime(u.createdAt) }}</small>
                <p v-if="u.note">
                  {{ u.note }}
                </p>
                <div
                  v-if="u.photoIds.length"
                  class="mt-photos small"
                >
                  <button
                    v-for="p in u.photoIds"
                    :key="p"
                    type="button"
                    @click="lightbox = p"
                  >
                    <img
                      :src="photoUrl(p)"
                      alt=""
                      loading="lazy"
                    >
                  </button>
                </div>
              </div>
            </li>
          </ol>
        </template>
      </section>
    </div>

    <BottomSheet
      :open="Boolean(acting)"
      :title="sheetTitle"
      @close="closeAction"
    >
      <p
        v-if="actionError"
        class="banner err"
        role="alert"
      >
        <span aria-hidden="true">✕</span><span>{{ actionError }}</span>
      </p>
      <p
        v-if="acting"
        class="text-sm text-[var(--color-ink-700)]"
      >
        <template v-if="acting.defect">
          <b>{{ acting.defect.itemLabel }}</b>: {{ acting.defect.defect }}.
        </template>
        {{ ACTION_HELP[acting.action] }}
      </p>
      <label class="field mt-4">
        <span>{{ acting?.action === 'MARK_REPAIRED' ? 'What was done' : acting?.action === 'REOPEN' ? 'What still needs work' : 'Note' }}</span>
        <textarea
          v-model="note"
          class="input"
          rows="3"
          maxlength="1000"
          :placeholder="acting?.action === 'MARK_REPAIRED' ? 'Replaced the left steer tire, torqued lugs…' : ''"
        />
      </label>
      <div class="mt-upload">
        <div
          v-for="p in photos"
          :key="p.id"
          class="mt-upload-thumb"
        >
          <img
            :src="p.preview"
            alt=""
          >
          <button
            type="button"
            aria-label="Remove photo"
            @click="photos = photos.filter(x => x.id !== p.id)"
          >
            ×
          </button>
        </div>
        <label class="mt-upload-add">
          <input
            type="file"
            class="sr-only"
            accept="image/*"
            multiple
            :disabled="busy"
            @change="addPhotos"
          >
          {{ uploading ? 'Uploading…' : '+ Photos' }}
        </label>
      </div>
      <div class="sheet-actions">
        <button
          type="button"
          class="btn-cancel"
          :disabled="busy"
          @click="closeAction"
        >
          Cancel
        </button>
        <button
          type="button"
          class="btn-save"
          :class="{ danger: acting?.action === 'REOPEN' }"
          :disabled="busy || uploading > 0"
          @click="submitAction"
        >
          {{ busy ? 'Saving…' : 'Save' }}
        </button>
      </div>
    </BottomSheet>

    <Teleport to="body">
      <div
        v-if="lightbox"
        class="mt-lightbox"
        role="dialog"
        aria-modal="true"
        @click="lightbox = null"
      >
        <img
          :src="photoUrl(lightbox)"
          alt="Photo"
        >
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.mt-tiles {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--s3);
  margin-bottom: var(--s4);
}
.mt-tile {
  text-align: left;
  background: #fff;
  border: 1px solid var(--color-line-200);
  border-left: 4px solid var(--color-navy-900);
  border-radius: var(--radius-lg);
  padding: var(--s3) var(--s4);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.mt-tile b { font-size: 1.75rem; color: var(--color-navy-900); line-height: 1.1; }
.mt-tile span { font-size: var(--text-xs); color: var(--color-ink-500); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
.mt-tile.alert { border-left-color: var(--color-err-600); }
.mt-tile.alert b { color: var(--color-err-600); }
.mt-tile.info { border-left-color: var(--color-blue-500); }
.mt-tile.info b { color: var(--color-blue-500); }
button.mt-tile { cursor: pointer; }
.mt-tile.on { box-shadow: 0 0 0 2px var(--color-blue-100); }

.mt-toolbar { display: flex; gap: var(--s3); flex-wrap: wrap; align-items: center; }
.mt-seg { display: inline-flex; background: var(--color-paper-100); border-radius: 999px; padding: 3px; }
.mt-seg button { border: 0; background: transparent; padding: 8px 16px; border-radius: 999px; font-weight: 600; font-size: var(--text-sm); color: var(--color-ink-700); cursor: pointer; }
.mt-seg button.on { background: var(--color-navy-900); color: #fff; }

.mt-layout { display: grid; gap: var(--s4); grid-template-columns: 1fr; }
@media (min-width: 1024px) {
  .mt-layout.has-detail { grid-template-columns: minmax(300px, 380px) 1fr; align-items: start; }
  .mt-back { display: none; }
}
@media (max-width: 1023px) {
  .mt-layout.has-detail .mt-list { display: none; }
}

.mt-list { display: flex; flex-direction: column; gap: var(--s2); }
.mt-row { display: flex; gap: var(--s3); padding: var(--s3); text-align: left; cursor: pointer; border-left: 4px solid transparent; width: 100%; }
.mt-row.on { border-color: var(--color-blue-500); box-shadow: 0 0 0 2px var(--color-blue-100); }
.mt-row.oos { border-left-color: var(--color-err-600); }
.mt-row-photo { width: 56px; height: 56px; flex: none; border-radius: 10px; overflow: hidden; background: var(--color-paper-100); display: grid; place-items: center; font-size: 22px; }
.mt-row-photo img { width: 100%; height: 100%; object-fit: cover; }
.mt-row-main { min-width: 0; flex: 1; }
.mt-row-top { display: flex; justify-content: space-between; gap: var(--s2); align-items: center; }
.mt-row-top b { color: var(--color-navy-900); }
.mt-row-units { margin: 2px 0 0; font-weight: 600; color: var(--color-ink-700); font-size: var(--text-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mt-row-meta { margin: 2px 0 0; color: var(--color-ink-500); font-size: var(--text-xs); }
.mt-oos { margin-left: 6px; color: var(--color-err-600); font-weight: 700; }

.mt-detail { display: flex; flex-direction: column; gap: var(--s3); min-width: 0; }
.mt-hero { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--s3); background: var(--color-navy-900); color: #fff; border-radius: var(--radius-lg); padding: var(--s4) var(--s5); }
.mt-hero h2 { margin: 2px 0; font-size: 1.6rem; color: #fff; }
.mt-hero p { margin: 0; color: #c8dbee; font-size: var(--text-sm); }
.mt-hero-eyebrow { color: var(--color-blue-400); font-weight: 700; font-size: var(--text-xs); text-transform: uppercase; letter-spacing: 0.08em; }

.mt-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: var(--s3); padding: var(--s4); margin: 0; }
.mt-facts .wide { grid-column: 1 / -1; }
.mt-facts dt { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--color-ink-500); }
.mt-facts dd { margin: 2px 0 0; font-weight: 600; color: var(--color-navy-900); }
.mt-facts dd.ok { color: var(--color-ok-600); }
.mt-facts dd.err { color: var(--color-err-600); }

.mt-actions { display: flex; gap: var(--s2); flex-wrap: wrap; }
.mt-actions .btn-ghost { display: inline-flex; gap: 6px; align-items: center; }

.mt-defect { padding: var(--s4); border-left: 4px solid var(--color-line-200); display: flex; flex-direction: column; gap: var(--s2); }
.mt-defect.sev-oos { border-left-color: var(--color-err-600); }
.mt-defect.sev-major { border-left-color: var(--color-warn-600); }
.mt-defect.sev-minor { border-left-color: #c89310; }
.mt-defect-head { display: flex; gap: var(--s3); align-items: flex-start; }
.mt-num { width: 32px; height: 32px; flex: none; border-radius: 10px; background: var(--color-navy-900); color: #fff; display: grid; place-items: center; font-weight: 800; }
.mt-defect-title { flex: 1; min-width: 0; }
.mt-defect-title small { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; font-weight: 700; color: var(--color-ink-500); }
.mt-defect-title b { display: block; color: var(--color-navy-900); }
.mt-defect-title p { margin: 2px 0 0; color: var(--color-ink-700); }
.mt-defect-chips { display: flex; flex-direction: column; gap: 4px; align-items: flex-end; }
.mt-sev { font-size: var(--text-xs); font-weight: 700; padding: 3px 9px; border-radius: 999px; border: 1px solid currentColor; }
.sev-oos .mt-sev { color: var(--color-err-600); }
.sev-major .mt-sev { color: var(--color-warn-600); }
.sev-minor .mt-sev { color: #9a700a; }
.mt-quote { margin: 0; font-style: italic; color: var(--color-ink-700); }
.mt-reopen { margin: 0; color: var(--color-err-600); font-weight: 700; font-size: var(--text-sm); }
.mt-photos { display: flex; gap: var(--s2); flex-wrap: wrap; }
.mt-photos button { padding: 0; border: 1px solid var(--color-line-200); border-radius: 10px; overflow: hidden; width: 104px; height: 104px; cursor: zoom-in; background: var(--color-paper-100); }
.mt-photos.small button { width: 64px; height: 64px; }
.mt-photos img { width: 100%; height: 100%; object-fit: cover; }
.mt-mini-timeline { margin: 0; padding-left: 18px; font-size: var(--text-xs); color: var(--color-ink-500); }
.mt-defect-actions { display: flex; flex-wrap: wrap; gap: var(--s2); }
.mt-defect-actions button { width: auto; min-height: 40px; padding: 0 14px; }

.mt-h3 { margin: var(--s3) 0 0; color: var(--color-navy-900); }
.mt-timeline { list-style: none; margin: 0; padding: 0; }
.mt-timeline li { display: flex; gap: var(--s3); padding: var(--s2) 0; border-bottom: 1px solid var(--color-line-200); }
.mt-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--color-blue-500); margin-top: 5px; flex: none; }
.mt-timeline b { color: var(--color-navy-900); display: block; }
.mt-timeline small { color: var(--color-ink-500); }
.mt-timeline p { margin: 4px 0 0; }

.mt-upload { display: flex; gap: var(--s2); flex-wrap: wrap; margin-top: var(--s3); }
.mt-upload-thumb { position: relative; width: 72px; height: 72px; border-radius: 10px; overflow: hidden; }
.mt-upload-thumb img { width: 100%; height: 100%; object-fit: cover; }
.mt-upload-thumb button { position: absolute; top: 2px; right: 2px; width: 22px; height: 22px; border-radius: 50%; border: 0; background: rgba(5, 37, 67, 0.8); color: #fff; cursor: pointer; }
.mt-upload-add { width: 72px; height: 72px; border-radius: 10px; border: 2px dashed var(--color-line-300); display: grid; place-items: center; font-size: var(--text-xs); font-weight: 700; color: var(--color-ink-500); cursor: pointer; text-align: center; }

.mt-lightbox { position: fixed; inset: 0; background: rgba(3, 26, 48, 0.88); display: grid; place-items: center; z-index: 1000; cursor: zoom-out; padding: 24px; }
.mt-lightbox img { max-width: 100%; max-height: 100%; border-radius: 12px; }
</style>
