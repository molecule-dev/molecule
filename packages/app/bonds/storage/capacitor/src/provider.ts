/**
 * Capacitor Preferences storage provider implementation for `@molecule/app-storage`.
 *
 * Persists values natively in iOS `UserDefaults` and Android `SharedPreferences`
 * via `@capacitor/preferences` (which is never evicted by WebView cache clearing),
 * with transparent `localStorage` fallback when running in a browser without the plugin.
 *
 * @module
 */

import { getLogger } from '@molecule/app-logger'
import type { StorageCodec, StorageProvider } from '@molecule/app-storage'

import type { CapacitorPreferencesPlugin, CapacitorStorageConfig } from './types.js'

const PREFERENCES_PACKAGE = '@capacitor/preferences'

let resolvedPreferences: CapacitorPreferencesPlugin | undefined

/**
 * Checks whether an unknown object satisfies the `CapacitorPreferencesPlugin` contract.
 *
 * @param value - Value to inspect.
 * @returns `true` if the value exposes `get`, `set`, `remove`, `clear`, and `keys`.
 */
function isPreferencesPlugin(value: unknown): value is CapacitorPreferencesPlugin {
  if (!value || typeof value !== 'object') return false
  const methods: ReadonlyArray<keyof CapacitorPreferencesPlugin> = [
    'get',
    'set',
    'remove',
    'clear',
    'keys',
  ]
  return methods.every(
    (method) => Reflect.has(value, method) && typeof Reflect.get(value, method) === 'function',
  )
}

/**
 * Creates a `CapacitorPreferencesPlugin` backed by browser `localStorage` when running
 * on the web without `@capacitor/preferences` installed.
 *
 * @returns A `localStorage`-backed plugin adapter, or `undefined` if `localStorage` is unavailable.
 */
function createWebFallbackPlugin(): CapacitorPreferencesPlugin | undefined {
  try {
    const store = globalThis.localStorage
    if (!store || typeof store.getItem !== 'function') return undefined
    return {
      async get({ key }) {
        return { value: store.getItem(key) }
      },
      async set({ key, value }) {
        store.setItem(key, value)
      },
      async remove({ key }) {
        store.removeItem(key)
      },
      async clear() {
        store.clear()
      },
      async keys() {
        const result: string[] = []
        for (let i = 0; i < store.length; i += 1) {
          const key = store.key(i)
          if (key !== null) result.push(key)
        }
        return { keys: result }
      },
    }
  } catch (_error) {
    // Accessing localStorage can throw in restricted WebViews or private browsing.
    return undefined
  }
}

/**
 * Lazily imports `@capacitor/preferences`, falling back to `localStorage` on web.
 *
 * @param injected - Optional injected plugin implementation.
 * @returns A `CapacitorPreferencesPlugin` implementation.
 */
async function getPreferences(
  injected?: CapacitorPreferencesPlugin,
): Promise<CapacitorPreferencesPlugin> {
  if (injected) return injected
  if (resolvedPreferences) return resolvedPreferences

  try {
    const mod: unknown = await import(PREFERENCES_PACKAGE)
    const candidate =
      mod && typeof mod === 'object' && 'Preferences' in mod
        ? (mod as { Preferences?: unknown }).Preferences
        : mod
    if (isPreferencesPlugin(candidate)) {
      resolvedPreferences = candidate
      return candidate
    }
  } catch (_error) {
    // @capacitor/preferences is an optional peer; fall back to localStorage on web if available.
  }

  const webFallback = createWebFallbackPlugin()
  if (webFallback) return webFallback

  throw new Error(
    `\`${PREFERENCES_PACKAGE}\` is required but not installed. Install it with: \`npm install ${PREFERENCES_PACKAGE}\``,
  )
}

/**
 * Creates a Capacitor-backed `StorageProvider` implementing `@molecule/app-storage`.
 *
 * @param config - Optional prefix, group, serialization, codec, or plugin overrides.
 * @returns A `StorageProvider` backed by `@capacitor/preferences`.
 */
export function createCapacitorStorageProvider(
  config: CapacitorStorageConfig = {},
): StorageProvider {
  const logger = getLogger('storage')
  const {
    prefix = '',
    group,
    serialize = JSON.stringify,
    deserialize = JSON.parse,
    codecs = [],
    plugin,
  } = config

  let groupConfigured = false

  const getKey = (key: string): string => `${prefix}${key}`
  const stripPrefix = (key: string): string =>
    prefix && key.startsWith(prefix) ? key.slice(prefix.length) : key

  const findCodec = (key: string): StorageCodec | undefined =>
    codecs.find((codec) => codec.matches(key))

  const encodeValue = (key: string, value: unknown): string => {
    const codec = findCodec(key)
    return codec ? codec.encode(value) : serialize(value)
  }

  const decodeValue = <T>(key: string, raw: string): T => {
    const codec = findCodec(key)
    return (codec ? codec.decode(raw) : deserialize(raw)) as T
  }

  const loadPlugin = async (): Promise<CapacitorPreferencesPlugin> => {
    const prefs = await getPreferences(plugin)
    if (group && !groupConfigured && typeof prefs.configure === 'function') {
      await prefs.configure({ group })
      groupConfigured = true
    }
    return prefs
  }

  const provider: StorageProvider = {
    async get<T = unknown>(key: string): Promise<T | null> {
      try {
        const prefs = await loadPlugin()
        const { value } = await prefs.get({ key: getKey(key) })
        if (value === null || value === undefined) return null
        return decodeValue<T>(key, value)
      } catch (err) {
        logger.warn('Failed to get value from Capacitor storage', key, err)
        return null
      }
    },

    async set<T = unknown>(key: string, value: T): Promise<void> {
      try {
        const prefs = await loadPlugin()
        await prefs.set({ key: getKey(key), value: encodeValue(key, value) })
      } catch (error) {
        throw new Error(`Failed to set value for key "${key}" in Capacitor storage`, {
          cause: error,
        })
      }
    },

    async remove(key: string): Promise<void> {
      const prefs = await loadPlugin()
      await prefs.remove({ key: getKey(key) })
    },

    async clear(): Promise<void> {
      const prefs = await loadPlugin()
      if (prefix) {
        const { keys } = await prefs.keys()
        const prefixedKeys = keys.filter((k) => k.startsWith(prefix))
        await Promise.all(prefixedKeys.map((k) => prefs.remove({ key: k })))
      } else {
        await prefs.clear()
      }
    },

    async keys(): Promise<string[]> {
      const prefs = await loadPlugin()
      const { keys } = await prefs.keys()
      if (prefix) {
        return keys.filter((k) => k.startsWith(prefix)).map(stripPrefix)
      }
      return [...keys]
    },

    async getMany<T = unknown>(keys: string[]): Promise<Map<string, T | null>> {
      const entries = await Promise.all(
        keys.map(async (key) => [key, await provider.get<T>(key)] as const),
      )
      return new Map(entries)
    },

    async setMany<T = unknown>(entries: Array<[string, T]>): Promise<void> {
      await Promise.all(entries.map(([key, value]) => provider.set(key, value)))
    },

    async removeMany(keys: string[]): Promise<void> {
      const prefs = await loadPlugin()
      await Promise.all(keys.map((key) => prefs.remove({ key: getKey(key) })))
    },
  }

  return provider
}

/** Default Capacitor storage provider backed by `@capacitor/preferences`. */
export const provider: StorageProvider = createCapacitorStorageProvider()
