/**
 * RevenueCat in-app purchase provider for `@molecule/app-iap`.
 *
 * Bridges `@revenuecat/purchases-capacitor` (Apple App Store StoreKit 2 and
 * Google Play Billing) into Molecule's `IAPProvider` interface, pairing with
 * `@molecule/api-payments-revenuecat` on the server.
 *
 * @example
 * ```typescript
 * import { setProvider, initialize, register, refresh, order } from '@molecule/app-iap'
 * import { createRevenueCatIAPProvider } from '@molecule/app-iap-revenuecat'
 *
 * setProvider(
 *   createRevenueCatIAPProvider({
 *     iosApiKey: import.meta.env.VITE_REVENUECAT_IOS_KEY,
 *     androidApiKey: import.meta.env.VITE_REVENUECAT_ANDROID_KEY,
 *   }),
 * )
 *
 * register([{ id: 'pro_monthly', alias: 'pro', type: 'subscription' }])
 * await initialize()
 * await refresh()
 * await order('pro')
 * ```
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
