import { readFileSync } from 'node:fs'
import type { LatLon } from '#shared/utils/traffic-corridors'

/**
 * The Yard Link Traffic Engine (the `traffic-engine` service in
 * docker-compose.yml): NYC DOT speed sensors and 511NY incidents. Only this
 * server talks to it, over the private network, with the token the `secrets`
 * container generated; phones never see the engine or its token.
 */
export class TrafficEngineError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export const DEFAULT_TRAFFIC_ENGINE_URL = 'http://traffic-engine:8080'
const TOKEN_FILE = '/run/yardlink/traffic-engine-token'

let tokenCache: { value: string, at: number } | null = null

/** The shared service token, re-read every minute so a rotated file is picked up. */
function engineToken(): string {
  if (tokenCache && Date.now() - tokenCache.at < 60_000) return tokenCache.value
  let value = (process.env.NUXT_TRAFFIC_ENGINE_TOKEN ?? '').trim()
  if (!value) {
    try {
      value = readFileSync(process.env.NUXT_TRAFFIC_ENGINE_TOKEN_FILE || TOKEN_FILE, 'utf8').trim()
    }
    catch {
      value = ''
    }
  }
  tokenCache = { value, at: Date.now() }
  return value
}

export interface EngineSensor {
  id: string
  name: string
  speed_mph: number | null
  travel_time_seconds: number | null
  observed_at: string
  geometry: LatLon[]
  valid: boolean
}

export interface EngineIncident {
  id: string
  type: string
  description: string
  road: string
  direction: string
  latitude: number
  longitude: number
  match: string
  distance_from_corridor_m: number
  last_updated: string
}

export interface EngineReading {
  label: string | null
  status: string
  travel_time_seconds: number | null
  observed_at: string | null
  age_seconds?: number | null
  coverage: number | null
  segments: EngineSensor[]
  incidents: EngineIncident[]
  incident_status: string
  incident_count: number | null
}

export interface EngineLive {
  corridor_id: number
  checked_at: string | null
  forward: EngineReading
  reverse: EngineReading
}

export interface EngineCorridorBody {
  name: string
  provider: 'nyc_dot'
  points: Array<[number, number]>
  forward: { label: string, link_ids: string[], baseline_seconds?: number | null }
  reverse: { label: string, link_ids: string[] }
  incident_road: string
  incident_radius_m: number
}

export function useTrafficEngine(baseUrl: string) {
  const base = baseUrl.replace(/\/+$/, '')

  /** Changes wait out the engine's own collection run (it answers 409 while polling). */
  async function call<T>(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await once<T>(method, path, body, timeoutMs)
      }
      catch (error) {
        if (method === 'GET' || attempt >= 4 || !(error instanceof TrafficEngineError && error.status === 409)) throw error
        await new Promise(resolve => setTimeout(resolve, 3_000))
      }
    }
  }

  async function once<T>(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
    const token = engineToken()
    if (!token) throw new TrafficEngineError('The traffic engine token is missing on this server.', 503)
    let response: Response
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    }
    catch {
      throw new TrafficEngineError('The traffic engine is not reachable right now.', 503)
    }
    const json = await response.json().catch(() => null) as { detail?: unknown } | null
    if (!response.ok) {
      const detail = typeof json?.detail === 'string' ? json.detail : Array.isArray(json?.detail) ? 'The traffic engine rejected the corridor.' : ''
      throw new TrafficEngineError(detail ? `Traffic engine: ${detail}` : `The traffic engine responded ${response.status}.`, response.status)
    }
    return json as T
  }

  return {
    async healthCheck(): Promise<{ healthy: boolean, message: string }> {
      try {
        const health = await call<{ status: string, last_poll: string | null, providers: Record<string, { status: string, count?: number }> }>('GET', '/api/health', undefined, 4_000)
        const nyc = health.providers.nyc_dot
        const incidents = health.providers['511ny']?.status
        const sensors = nyc?.status === 'ok' ? `${nyc.count ?? 0} NYC DOT sensors` : 'NYC DOT feed not read yet'
        const incidentText = incidents === 'ok' ? '511NY incidents on' : incidents === 'error' ? '511NY incidents failing' : '511NY incidents off (no key)'
        return { healthy: health.status === 'ready' || health.status === 'polling', message: `${health.status}: ${sensors}; ${incidentText}.` }
      }
      catch (error) {
        return { healthy: false, message: error instanceof Error ? error.message : 'Not reachable.' }
      }
    },
    /** Every sensor the engine has read, with its line, for matching against a route. Costs no upstream request. */
    sensors: () => call<EngineSensor[]>('GET', '/api/sensors?q='),
    createCorridor: (body: EngineCorridorBody) => call<{ id: number }>('POST', '/api/corridors', body),
    replaceCorridor: (id: number, body: EngineCorridorBody) => call<{ id: number }>('PUT', `/api/corridors/${id}`, body),
    async deleteCorridor(id: number): Promise<void> {
      try {
        await call('DELETE', `/api/corridors/${id}`)
      }
      catch (error) {
        if (!(error instanceof TrafficEngineError && error.status === 404)) throw error
      }
    },
    /** Asks the engine to read NYC DOT now for one corridor (free; the engine allows one manual read per 30 s). */
    async refreshCorridor(id: number): Promise<void> {
      try {
        await call('POST', `/api/corridors/${id}/refresh`, {}, 45_000)
      }
      catch (error) {
        // Cooldown (429) or a poll already running (409): the engine's own schedule fills it shortly.
        if (!(error instanceof TrafficEngineError && (error.status === 429 || error.status === 409))) throw error
      }
    },
    /** Every corridor's latest reading. Reads the engine's memory; no upstream request. */
    liveAll: () => call<EngineLive[]>('GET', '/api/corridors/live'),
  }
}
