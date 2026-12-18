import { rescanStoredDocuments } from '../services/document-scan'

/**
 * Brings stored paperwork and fuel receipts up to the current document
 * scanner: every page the running engine didn't make is redone in the
 * background, one at a time, a minute after boot so it never slows startup. A failed
 * page is marked and left as it was.
 */
export default defineNitroPlugin(() => {
  setTimeout(async () => {
    try {
      const redone = await rescanStoredDocuments(useDb())
      if (redone) console.info(`[docscan] rescanned ${redone} stored document(s) and receipt(s) with the current scanner.`)
    }
    catch (error) {
      console.warn('[docscan] rescan stopped:', error instanceof Error ? error.message : error)
    }
  }, 60_000)
})
