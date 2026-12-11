/**
 * Type definitions for the RevenueCat in-app purchase provider.
 *
 * @module
 */

/** Store product returned by `@revenuecat/purchases-capacitor`. */
export interface RevenueCatStoreProduct {
  identifier: string
  description: string
  title: string
  price: number
  priceString: string
  currencyCode: string
  subscriptionPeriod?: string | null
  introPrice?: { priceString?: string; periodNumberOfUnits?: number; periodUnit?: string } | null
}

/** Customer entitlement and subscription snapshot from RevenueCat. */
export interface RevenueCatCustomerInfo {
  activeSubscriptions: string[]
  allPurchasedProductIdentifiers: string[]
  entitlements?: {
    active?: Record<
      string,
      {
        productIdentifier: string
        expirationDate?: string | null
        latestPurchaseDate?: string
        isActive?: boolean
      }
    >
  }
  managementURL?: string | null
  originalAppUserId?: string
}

/** Minimal structural contract for `@revenuecat/purchases-capacitor`'s `Purchases` plugin. */
export interface RevenueCatPurchasesPlugin {
  configure(options: { apiKey: string; appUserID?: string }): Promise<void>
  logIn?(options: { appUserID: string }): Promise<{ customerInfo: RevenueCatCustomerInfo }>
  logOut?(): Promise<{ customerInfo: RevenueCatCustomerInfo }>
  getProducts(options: {
    productIdentifiers: string[]
  }): Promise<{ products: RevenueCatStoreProduct[] }>
  purchaseStoreProduct(options: { product: RevenueCatStoreProduct }): Promise<{
    customerInfo: RevenueCatCustomerInfo
    productIdentifier?: string
    transaction?: {
      transactionIdentifier?: string
      productIdentifier?: string
      purchaseDate?: string
    }
  }>
  restorePurchases(): Promise<{ customerInfo: RevenueCatCustomerInfo }>
  getCustomerInfo(): Promise<{ customerInfo: RevenueCatCustomerInfo }>
  showManageSubscriptions?(): Promise<void>
  addCustomerInfoUpdateListener?(
    listener: (customerInfo: RevenueCatCustomerInfo) => void,
  ): Promise<string>
  removeCustomerInfoUpdateListener?(options: { listenerToRemove: string }): Promise<void>
}

/**
 * Configuration options for `createRevenueCatIAPProvider()`.
 */
export interface RevenueCatIAPConfig {
  /** Single RevenueCat public SDK key (used if platform-specific keys are omitted). */
  apiKey?: string
  /** Apple App Store RevenueCat public SDK key (`appl_...`). */
  iosApiKey?: string
  /** Google Play RevenueCat public SDK key (`goog_...`). */
  androidApiKey?: string
  /** Optional authenticated user ID passed to `Purchases.configure({ appUserID })`. */
  appUserId?: string
  /** Explicit platform override (`'ios' | 'android' | 'web'`). */
  platform?: 'ios' | 'android' | 'web'
  /** Optional injected `@revenuecat/purchases-capacitor` plugin (for tests or wrappers). */
  plugin?: RevenueCatPurchasesPlugin
  /** Optional custom `fetch` implementation for server receipt verification (`verify()`). */
  fetch?: typeof globalThis.fetch
}
