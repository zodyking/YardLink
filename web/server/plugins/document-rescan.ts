import { rescanStoredDocuments } from '../services/document-scan'

/**
 * Brings stored paperwork up to the current document scanner: every scanned
 * document the running engine didn't make is redone in the background, one
 * page at a time, a minute after boot so it never slows startup. A failed
 * page is marked and left as it was.
 */
export default defineNitroPlugin(() => {
  setTimeout(async () => {
    try {
      const redone = await rescanStoredDocuments(useDb())
      if (redone) console.info(`[docscan] rescanned ${redone} stored document(s) with the current scanner.`)
    }
    catch (error) {
      console.warn('[docscan] rescan stopped:', error instanceof Error ? error.message : error)
    }
  }, 60_000)
})
