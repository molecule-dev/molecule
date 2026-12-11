/**
 * Capacitor lifecycle provider for `@molecule/app-lifecycle`.
 *
 * Bridges `@capacitor/app` (foreground/background transitions, Universal Links /
 * App Links `appUrlOpen`, cold-start `getLaunchUrl`) and `@capacitor/network`
 * into Molecule's `LifecycleProvider` interface.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/app-lifecycle'
 * import { provider } from '@molecule/app-lifecycle-capacitor'
 *
 * setProvider(provider)
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
