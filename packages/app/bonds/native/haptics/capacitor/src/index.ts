/**
 * Capacitor haptics provider for `@molecule/app-haptics`.
 *
 * Bridges `@capacitor/haptics` (Taptic Engine on iOS, VibrationEffect on Android)
 * into Molecule's `HapticsProvider` interface with Web Vibration API fallback.
 *
 * @example
 * ```typescript
 * import { setProvider, impact } from '@molecule/app-haptics'
 * import { provider } from '@molecule/app-haptics-capacitor'
 *
 * setProvider(provider)
 * await impact('medium')
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
