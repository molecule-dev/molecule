/**
 * Capacitor app icon badge provider for `@molecule/app-badge`.
 *
 * Bridges `@capawesome/capacitor-badge` into Molecule's `BadgeProvider`
 * interface so unread counts stay synced on iOS/Android home screen icons, with
 * Web Badging API fallback on browsers.
 *
 * @example
 * ```typescript
 * import { setProvider, set } from '@molecule/app-badge'
 * import { provider } from '@molecule/app-badge-capacitor'
 *
 * setProvider(provider)
 * await set(5)
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
