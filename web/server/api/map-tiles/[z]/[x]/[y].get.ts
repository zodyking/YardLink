import { STREET_TILE_URL } from '#shared/utils/map-tiles'
import { requireAuth } from '../../../../utils/session'

/**
 * Street map tiles for the iPhone app, fetched by this server so the phone
 * talks to nobody but its Yard Link server. Same tiles as the web console
 * (keyless Esri street map, or the self-hosted NUXT_PUBLIC_MAP_TILES_URL).
 * Recently used tiles are kept in memory so a busy morning costs the tile
 * host little.
 */
const MAX_TILES = 1500
const cache = new Map<string, { body: Buffer, type: string, at: number }>()
const TTL_MS = 24 * 60 * 60 * 1000

function tileUrl(z: number, x: number, y: number): string {
  const custom = String(useRuntimeConfig().public.mapTilesUrl ?? '').trim()
  return (custom || STREET_TILE_URL)
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y))
}

export default defineEventHandler(async (event) => {
  await requireAuth(event)
  const z = Number(getRouterParam(event, 'z'))
  const x = Number(getRouterParam(event, 'x'))
  const y = Number(String(getRouterParam(event, 'y') ?? '').replace(/\.png$/, ''))
  const max = 2 ** z
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 0 || z > 19 || x < 0 || y < 0 || x >= max || y >= max) {
    throw createError({ statusCode: 400, statusMessage: 'Unknown tile.' })
  }

  const key = `${z}/${x}/${y}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) {
    cache.delete(key)
    cache.set(key, hit)
  }
  else {
    let response: Response
    try {
      response = await fetch(tileUrl(z, x, y), { redirect: 'error', signal: AbortSignal.timeout(8_000) })
    }
    catch {
      throw createError({ statusCode: 502, statusMessage: 'Map tiles are not reachable right now.' })
    }
    const type = response.headers.get('content-type') ?? ''
    if (!response.ok || !/^image\//.test(type)) {
      throw createError({ statusCode: response.status === 404 ? 404 : 502, statusMessage: 'Tile not available.' })
    }
    const body = Buffer.from(await response.arrayBuffer())
    if (body.length > 2_000_000) throw createError({ statusCode: 502, statusMessage: 'Tile too large.' })
    cache.set(key, { body, type, at: Date.now() })
    while (cache.size > MAX_TILES) cache.delete(cache.keys().next().value!)
  }

  const tile = cache.get(key)!
  setResponseHeaders(event, {
    'Content-Type': tile.type,
    'Cache-Control': 'private, max-age=86400',
  })
  return tile.body
})
