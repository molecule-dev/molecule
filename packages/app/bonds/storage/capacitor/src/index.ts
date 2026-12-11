/**
 * Capacitor Preferences storage provider for `@molecule/app-storage`.
 *
 * Stores key-value state natively in iOS `UserDefaults` and Android
 * `SharedPreferences` via `@capacitor/preferences` so auth sessions and user
 * preferences survive OS WebView cache eviction, with `localStorage` fallback
 * on web.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/app-storage'
 * import { createCapacitorStorageProvider } from '@molecule/app-storage-capacitor'
 *
 * setProvider(createCapacitorStorageProvider({ prefix: 'myapp_' }))
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
