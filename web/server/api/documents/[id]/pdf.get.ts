import { and, eq, isNull } from 'drizzle-orm'
import { documents } from '../../../database/schema'
import { useDocScanWorker } from '../../../services/docscan'
import { useObjectStorage } from '../../../services/storage'
import { assertTenant, requireAuth } from '../../../utils/session'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The document as a PDF. A scanned page is wrapped losslessly (img2pdf) at
 * 300 DPI, so it prints at its real size; a PDF on file is returned as is.
 */
export default defineEventHandler(async (event) => {
  const auth = await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id || !UUID_RE.test(id)) {
    throw createError({ statusCode: 400, statusMessage: 'Document id is required.' })
  }

  const [doc] = await useDb()
    .select()
    .from(documents)
    .where(and(eq(documents.id, id), isNull(documents.deletedAt)))
    .limit(1)
  assertTenant(auth, doc, 'Document')

  const stored = await useObjectStorage().get(doc!.storageKey)
  let body: Buffer
  if (doc!.mimeType === 'application/pdf') {
    body = stored
  }
  else if (doc!.mimeType.startsWith('image/')) {
    body = await useDocScanWorker().pdf([stored], { dpi: 300 }).catch((error: unknown) => {
      throw createError({ statusCode: 502, statusMessage: error instanceof Error ? error.message : 'The PDF could not be made.' })
    })
  }
  else {
    throw createError({ statusCode: 415, statusMessage: 'This file cannot be turned into a PDF.' })
  }

  const name = `${doc!.fileName.replace(/\.[^.]+$/, '').replace(/[\r\n"]/g, '_').slice(-170) || 'document'}.pdf`
  setHeader(event, 'Content-Type', 'application/pdf')
  setHeader(event, 'Content-Disposition', `inline; filename="${name}"`)
  setHeader(event, 'Cache-Control', 'private, max-age=120')
  setHeader(event, 'Content-Length', String(body.byteLength))
  return body
})
