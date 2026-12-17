/**
 * LaunchDarkly implementation of `FeatureFlagProvider`.
 *
 * Flag checks (`isEnabled`, `evaluateForUser`) are evaluated locally from the
 * environment's flag payload, polled from LaunchDarkly's server-side SDK
 * endpoint and held in memory. Flag management (`getFlag`, `getAllFlags`,
 * `setFlag`, `deleteFlag`) calls LaunchDarkly's REST API v2.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  FeatureFlag,
  FeatureFlagProvider,
  FeatureFlagUpdate,
  FlagContext,
} from '@molecule/api-feature-flags'

import { hasFlag, isFlagEnabled } from './evaluation.js'
import {
  buildCreateBody,
  buildInstructions,
  normalizeTargeting,
  requireEnvironment,
  toFeatureFlag,
} from './mapping.js'
import { createFlagStore } from './store.js'
import {
  createApiFlag,
  deleteApiFlag,
  getApiFlag,
  listApiFlags,
  patchApiFlag,
  resolveApiSettings,
} from './transport.js'
import type { LaunchDarklyFlagConfig } from './types.js'

/**
 * Whether a flag name can be one path segment of a REST API URL. An empty
 * name, a dot segment or a malformed string cannot name a LaunchDarkly flag,
 * and must never reach the URL: an empty one would address the flag LIST.
 *
 * @param name - The flag name.
 * @returns `true` when the name can be sent to LaunchDarkly.
 */
const isAddressable = (name: string): boolean => {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..') return false
  try {
    encodeURIComponent(name)
    return true
  } catch (_error) {
    // Intentional: a string with a lone surrogate cannot be URL-encoded, so
    // it cannot be a flag key either.
    return false
  }
}

/**
 * Creates a LaunchDarkly feature flag provider.
 *
 * Nothing is read or fetched here: secrets are resolved on each call, and
 * the flag payload is polled on the first check.
 *
 * @param config - Optional provider configuration; every field falls back to its `LAUNCHDARKLY_*` environment variable.
 * @returns A `FeatureFlagProvider` backed by LaunchDarkly.
 */
export const createProvider = (config?: LaunchDarklyFlagConfig): FeatureFlagProvider => {
  const store = createFlagStore(config)

  return {
    async isEnabled(flag: string, context?: FlagContext): Promise<boolean> {
      return isFlagEnabled(flag, await store.load(), context)
    },

    async getFlag(flag: string): Promise<FeatureFlag | null> {
      const settings = resolveApiSettings(config, 'getFlag')
      if (!isAddressable(flag)) return null
      const found = await getApiFlag(settings, flag)
      // An archived flag is no longer served, and `getAllFlags` leaves it out.
      if (!found || found.archived === true) return null
      return toFeatureFlag(flag, found, settings.environmentKey)
    },

    async setFlag(flag: FeatureFlagUpdate): Promise<FeatureFlag> {
      const settings = resolveApiSettings(config, 'updateFlag')
      if (!isAddressable(flag.name)) {
        throw new TypeError(
          'A feature flag needs a non-empty name that LaunchDarkly can use as its key',
        )
      }
      // Validated before any request: a rule LaunchDarkly cannot express
      // must not leave a half-configured flag behind.
      const desired = normalizeTargeting(flag)

      let current = await getApiFlag(settings, flag.name)
      if (!current) {
        await createApiFlag(settings, buildCreateBody(flag))
        current = await getApiFlag(settings, flag.name)
        if (!current) {
          throw new Error(`LaunchDarkly did not return flag "${flag.name}" after creating it`)
        }
      }
      if (current.archived === true) {
        throw new Error(
          `LaunchDarkly flag "${flag.name}" is archived. Restore it in LaunchDarkly, or delete it, before setting it.`,
        )
      }
      const environment = requireEnvironment(flag.name, current, settings.environmentKey)
      const instructions = buildInstructions(current, environment, flag, desired)
      const saved =
        instructions.length > 0 ? await patchApiFlag(settings, flag.name, instructions) : current
      store.invalidate()

      const savedEnvironment = saved.environments?.[settings.environmentKey]
      const createdAt = saved.creationDate ?? current.creationDate ?? Date.now()
      const result: FeatureFlag = {
        name: flag.name,
        enabled: flag.enabled,
        createdAt: new Date(createdAt),
        updatedAt: new Date(
          savedEnvironment?.lastModified ?? environment.lastModified ?? createdAt,
        ),
      }
      if (flag.description !== undefined) result.description = flag.description
      if (flag.rules !== undefined) result.rules = flag.rules
      if (flag.percentage !== undefined) result.percentage = flag.percentage
      return result
    },

    async getAllFlags(): Promise<FeatureFlag[]> {
      const settings = resolveApiSettings(config, 'listFlags')
      const flags = await listApiFlags(settings)
      const result: FeatureFlag[] = []
      for (const flag of flags) {
        if (typeof flag.key === 'string' && flag.archived !== true) {
          result.push(toFeatureFlag(flag.key, flag, settings.environmentKey))
        }
      }
      return result
    },

    async deleteFlag(flag: string): Promise<void> {
      const settings = resolveApiSettings(config, 'deleteFlag')
      if (!isAddressable(flag)) throw new Error(`Feature flag not found: ${flag}`)
      await deleteApiFlag(settings, flag)
      store.invalidate()
    },

    async evaluateForUser(userId: string, flags?: string[]): Promise<Record<string, boolean>> {
      const payload = await store.load()
      const names = flags && flags.length > 0 ? flags : Object.keys(payload.flags)
      const context: FlagContext = { userId }
      return Object.fromEntries(
        names
          .filter((name) => hasFlag(payload, name))
          .map((name) => [name, isFlagEnabled(name, payload, context)]),
      )
    },
  }
}

/** Lazily-initialized default provider instance. */
let _provider: FeatureFlagProvider | null = null

/**
 * Default LaunchDarkly feature flags provider instance. Lazily initializes
 * on first property access, configured entirely from the `LAUNCHDARKLY_*`
 * environment variables.
 */
export const provider: FeatureFlagProvider = new Proxy({} as FeatureFlagProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
