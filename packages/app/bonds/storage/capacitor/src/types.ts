/**
 * Type definitions for the Capacitor storage provider.
 *
 * @module
 */

import type { StorageCodec } from '@molecule/app-storage'

/**
 * Minimal structural contract matching `@capacitor/preferences`'s `Preferences` plugin.
 */
export interface CapacitorPreferencesPlugin {
  /** Configures the native preferences store group (iOS UserDefaults suite / Android SharedPreferences name). */
  configure?(options: { group: string }): Promise<void>
  /** Reads a raw string value by key. */
  get(options: { key: string }): Promise<{ value: string | null }>
  /** Writes a raw string value by key. */
  set(options: { key: string; value: string }): Promise<void>
  /** Removes a key. */
  remove(options: { key: string }): Promise<void>
  /** Clears all keys in the current group. */
  clear(): Promise<void>
  /** Lists all keys in the current group. */
  keys(): Promise<{ keys: string[] }>
}

/**
 * Configuration options for `createCapacitorStorageProvider()`.
 */
export interface CapacitorStorageConfig {
  /** Optional prefix prepended to every stored key to isolate namespaces. */
  prefix?: string
  /** Optional native preferences group (passed to `Preferences.configure({ group })`). */
  group?: string
  /** Custom serializer (defaults to `JSON.stringify`). */
  serialize?: (value: unknown) => string
  /** Custom deserializer (defaults to `JSON.parse`). */
  deserialize?: (value: string) => unknown
  /** Optional per-key codecs checked before `serialize`/`deserialize`. */
  codecs?: readonly StorageCodec[]
  /** Optional explicit plugin implementation (e.g. a Keychain/Keystore adapter or test double). */
  plugin?: CapacitorPreferencesPlugin
}
