/**
 * Capacitor status bar provider for `@molecule/app-status-bar`.
 *
 * Bridges `@capacitor/status-bar` into Molecule's `StatusBarProvider` contract,
 * automatically translating Molecule's content-oriented `StatusBarStyle` into
 * Capacitor's background-oriented `Style` enum.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/app-status-bar'
 * import { provider } from '@molecule/app-status-bar-capacitor'
 *
 * setProvider(provider)
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
