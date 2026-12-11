/**
 * Capacitor splash screen provider for `@molecule/app-splash-screen`.
 *
 * Bridges `@capacitor/splash-screen` into Molecule's `SplashScreenProvider` contract
 * so apps can hold the native launch splash until auth/state hydration completes and
 * fade it out cleanly.
 *
 * @example
 * ```typescript
 * import { setProvider, hide } from '@molecule/app-splash-screen'
 * import { provider } from '@molecule/app-splash-screen-capacitor'
 *
 * setProvider(provider)
 * await hide({ fadeOutDuration: 250 })
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
