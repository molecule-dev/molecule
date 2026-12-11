/**
 * Capacitor virtual keyboard provider for `@molecule/app-keyboard`.
 *
 * Bridges `@capacitor/keyboard` into Molecule's `KeyboardProvider` contract for
 * programmatic show/hide, iOS accessory bar & resize controls, and keyboard
 * height events.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/app-keyboard'
 * import { provider } from '@molecule/app-keyboard-capacitor'
 *
 * setProvider(provider)
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
