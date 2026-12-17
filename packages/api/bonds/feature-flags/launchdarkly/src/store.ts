/**
 * The in-memory copy of an environment's flags.
 *
 * Flag checks are evaluated from this copy, so they cost no request. The copy
 * is polled from LaunchDarkly on first use and revalidated — with a
 * conditional request, so an unchanged payload costs a 304 — once it is older
 * than the cache TTL. Concurrent checks share one request. When a refresh
 * fails, the last fetched copy keeps answering (LaunchDarkly's own SDKs do
 * the same); only a first load that fails throws.
 *
 * Internal — not part of the package's public API.
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'

import { fetchSdkPayload, resolveSdkSettings, type SdkSettings } from './transport.js'
import type { LaunchDarklyFlagConfig } from './types.js'
import type { SdkPayload } from './wire.js'

const logger = getLogger()

/** How long a payload is used before it is revalidated, unless the config says otherwise. */
const DEFAULT_CACHE_TTL_MS = 30_000

/** A fetched payload and when LaunchDarkly last confirmed it. */
interface Snapshot {
  /** The polling origin and SDK key it was fetched with. */
  source: string
  /** The flags and segments. */
  payload: SdkPayload
  /** The payload's entity tag. */
  etag: string | undefined
  /** When it was fetched or last revalidated (Unix ms). */
  checkedAt: number
}

/** A refresh that is under way. */
interface PendingRefresh {
  /** The polling origin and SDK key it is fetching with. */
  source: string
  /** The snapshot it will produce. */
  refresh: Promise<Snapshot>
}

/** One provider's copy of the environment's flags. */
export interface FlagStore {
  /**
   * Returns the flag payload to evaluate, polling LaunchDarkly when there is
   * none yet or the one held is due for revalidation.
   *
   * @returns The flags and segments.
   */
  load(): Promise<SdkPayload>

  /**
   * Marks the payload out of date, so the next `load()` polls LaunchDarkly.
   * Called after this process changes a flag.
   */
  invalidate(): void
}

/**
 * Creates the flag store of one provider.
 *
 * @param config - The provider config.
 * @returns The store. Nothing is fetched until the first `load()`.
 */
export const createFlagStore = (config?: LaunchDarklyFlagConfig): FlagStore => {
  let snapshot: Snapshot | null = null
  let pending: PendingRefresh | null = null
  let invalidated = false

  /**
   * Reads the cache TTL.
   *
   * @returns The configured TTL when it is a non-negative number, else the default.
   */
  const ttl = (): number => {
    const configured = config?.cacheTtlMs
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= 0
      ? configured
      : DEFAULT_CACHE_TTL_MS
  }

  /**
   * Polls LaunchDarkly once.
   *
   * @param settings - The resolved SDK settings.
   * @param source - The polling origin and SDK key, as one cache key.
   * @param held - The snapshot held for that source, if any.
   * @returns The new snapshot — the held one, re-stamped, when the poll fails.
   */
  const refresh = async (
    settings: SdkSettings,
    source: string,
    held: Snapshot | null,
  ): Promise<Snapshot> => {
    try {
      const polled = await fetchSdkPayload(settings, held ?? undefined)
      return { source, payload: polled.payload, etag: polled.etag, checkedAt: Date.now() }
    } catch (error) {
      if (!held) throw error
      // Already reported to telemetry by the transport. Stamping the held
      // snapshot spaces the retries one TTL apart.
      logger.warn('LaunchDarkly flag refresh failed; evaluating the last fetched flags:', error)
      return { ...held, checkedAt: Date.now() }
    }
  }

  return {
    async load(): Promise<SdkPayload> {
      const settings = resolveSdkSettings(config)
      const source = `${settings.baseUrl} ${settings.sdkKey}`
      const held = snapshot?.source === source ? snapshot : null
      if (held && !invalidated && Date.now() - held.checkedAt < ttl()) return held.payload

      const joined = pending
      if (joined?.source === source) return (await joined.refresh).payload

      invalidated = false
      const started: PendingRefresh = { source, refresh: refresh(settings, source, held) }
      pending = started
      try {
        const next = await started.refresh
        // A refresh that was superseded (an invalidation, or another key)
        // must not overwrite what came after it.
        if (pending === started) snapshot = next
        return next.payload
      } finally {
        if (pending === started) pending = null
      }
    },

    invalidate(): void {
      invalidated = true
      pending = null
    },
  }
}
