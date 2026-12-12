/**
 * RevenueCat in-app purchase provider implementation for `@molecule/app-iap`.
 *
 * Bridges `@revenuecat/purchases-capacitor` (StoreKit 2 on iOS, Google Play
 * Billing on Android) into Molecule's `IAPProvider` contract, pairing directly
 * with `@molecule/api-payments-revenuecat` on the backend.
 *
 * @module
 */

import { t } from '@molecule/app-i18n'
import type {
  ErrorEventHandler,
  IAPError,
  IAPEvent,
  IAPEventHandler,
  IAPProvider,
  Product,
  ProductDefinition,
  ProductEventHandler,
  PurchaseResult,
  SubscriptionPeriod,
  Transaction,
  VerificationResult,
} from '@molecule/app-iap'
import { getLogger } from '@molecule/app-logger'

import type {
  RevenueCatCustomerInfo,
  RevenueCatIAPConfig,
  RevenueCatPurchasesPlugin,
  RevenueCatStoreProduct,
} from './types.js'

const REVENUECAT_PACKAGE = '@revenuecat/purchases-capacitor'

/**
 * Parses an ISO-8601 duration string (e.g. `P1M`, `P1Y`, `P1W`) into a Molecule `SubscriptionPeriod`.
 *
 * @param period - Raw RevenueCat / StoreKit / Play Billing ISO-8601 duration string.
 * @returns Normalized `SubscriptionPeriod`, or `undefined` if unrecognized.
 */
function parseSubscriptionPeriod(period?: string | null): SubscriptionPeriod | undefined {
  if (!period) return undefined
  const normalized = period.toUpperCase()
  if (normalized.includes('W')) return 'weekly'
  if (normalized.includes('M')) return 'monthly'
  if (normalized.includes('Y')) return 'yearly'
  return undefined
}

/**
 * Detects whether a RevenueCat error indicates the user dismissed the store payment sheet.
 *
 * @param error - Caught error from `purchaseStoreProduct`.
 * @returns `true` if the purchase was cancelled by the user.
 */
function isPurchaseCancelled(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('userCancelled' in error && error.userCancelled === true) return true
  const code = 'code' in error ? String(error.code) : ''
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  return code === '1' || code === 'PURCHASE_CANCELLED_ERROR' || /cancel/i.test(message)
}

/**
 * Detects the active runtime platform synchronously from Capacitor's global bridge.
 *
 * @param override - Optional explicit platform override.
 * @returns `'ios'`, `'android'`, `'web'`, or `'unknown'`.
 */
function detectPlatformSync(
  override?: 'ios' | 'android' | 'web',
): 'ios' | 'android' | 'web' | 'unknown' {
  if (override) return override
  const winCap = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor
  if (typeof winCap?.getPlatform === 'function') {
    const p = winCap.getPlatform()
    if (p === 'ios' || p === 'android' || p === 'web') return p
  }
  return typeof globalThis.window !== 'undefined' ? 'web' : 'unknown'
}

/**
 * Creates a RevenueCat `IAPProvider` backed by `@revenuecat/purchases-capacitor`.
 *
 * @param config - SDK API keys (`iosApiKey`, `androidApiKey`, or `apiKey`), optional `appUserId`, or test overrides.
 * @returns An `IAPProvider` implementing `@molecule/app-iap`.
 */
export function createRevenueCatIAPProvider(config: RevenueCatIAPConfig = {}): IAPProvider {
  const logger = getLogger('iap')
  const definitions = new Map<string, ProductDefinition>()
  const aliasToId = new Map<string, string>()
  const products = new Map<string, Product>()
  const rawStoreProducts = new Map<string, RevenueCatStoreProduct>()
  const eventListeners = new Map<IAPEvent, Set<IAPEventHandler>>()
  interface ProductListenerBucket {
    updated: Set<ProductEventHandler>
    approved: Set<ProductEventHandler>
    finished: Set<ProductEventHandler>
    cancelled: Set<ProductEventHandler>
    error: Set<ErrorEventHandler>
  }
  const productListeners = new Map<string, ProductListenerBucket>()

  let initialized = false
  let customerListenerId: string | undefined
  let lastManagementUrl: string | undefined

  const emit = (event: IAPEvent, data: unknown): void => {
    for (const handler of eventListeners.get(event) ?? []) {
      handler(data)
    }
  }

  const getProductBucket = (id: string): ProductListenerBucket => {
    let bucket = productListeners.get(id)
    if (!bucket) {
      bucket = {
        updated: new Set(),
        approved: new Set(),
        finished: new Set(),
        cancelled: new Set(),
        error: new Set(),
      }
      productListeners.set(id, bucket)
    }
    return bucket
  }

  const resolveId = (idOrAlias: string): string => aliasToId.get(idOrAlias) ?? idOrAlias

  const emitProductEvent = (
    kind: 'updated' | 'approved' | 'finished' | 'cancelled',
    product: Product,
  ): void => {
    const ids = new Set([product.id, product.alias])
    for (const key of ids) {
      const bucket = productListeners.get(key)
      if (!bucket) continue
      for (const handler of bucket[kind]) handler(product)
    }
  }

  const emitProductError = (idOrAlias: string | undefined, error: IAPError): void => {
    if (idOrAlias) {
      const product = products.get(resolveId(idOrAlias))
      const keys = new Set([idOrAlias, ...(product ? [product.id, product.alias] : [])])
      for (const key of keys) {
        const bucket = productListeners.get(key)
        if (!bucket) continue
        for (const handler of bucket.error) handler(error)
      }
    }
    emit('error', error)
  }

  const loadPlugin = async (): Promise<RevenueCatPurchasesPlugin> => {
    if (config.plugin) return config.plugin
    try {
      const mod = (await import(REVENUECAT_PACKAGE)) as { Purchases?: RevenueCatPurchasesPlugin }
      if (mod.Purchases) return mod.Purchases
      throw new TypeError('Module does not export Purchases')
    } catch (error) {
      throw new Error(
        `\`${REVENUECAT_PACKAGE}\` is required but not installed. Install it with: \`npm install ${REVENUECAT_PACKAGE}\``,
        { cause: error },
      )
    }
  }

  const applyCustomerInfo = (info: RevenueCatCustomerInfo): void => {
    if (info.managementURL) {
      lastManagementUrl = info.managementURL
    }
    const activeSubscriptionSet = new Set<string>(info.activeSubscriptions ?? [])
    const nonConsumableOwnedSet = new Set<string>(info.allPurchasedProductIdentifiers ?? [])
    const activeEntitlements = Object.values(info.entitlements?.active ?? {})
    for (const ent of activeEntitlements) {
      if (ent.productIdentifier) {
        activeSubscriptionSet.add(ent.productIdentifier)
        nonConsumableOwnedSet.add(ent.productIdentifier)
      }
    }

    for (const product of products.values()) {
      const isOwned =
        product.type === 'non-consumable'
          ? nonConsumableOwnedSet.has(product.id)
          : activeSubscriptionSet.has(product.id)
      const matchingEnt = activeEntitlements.find((e) => e.productIdentifier === product.id)
      const changed = product.owned !== isOwned
      product.owned = isOwned
      if (isOwned) {
        product.state = 'owned'
        if (matchingEnt?.expirationDate) {
          product.transaction = {
            id: product.transaction?.id ?? `rc-${product.id}`,
            expirationTime: new Date(matchingEnt.expirationDate),
            purchaseTime: matchingEnt.latestPurchaseDate
              ? new Date(matchingEnt.latestPurchaseDate)
              : product.transaction?.purchaseTime,
            isValid: true,
            raw: matchingEnt,
          }
        }
      } else if (product.state === 'owned') {
        product.state = rawStoreProducts.has(product.id) ? 'valid' : 'registered'
        emit('expired', product)
      }
      if (changed) {
        emit('product-updated', product)
        emitProductEvent('updated', product)
      }
    }
  }

  const provider: IAPProvider = {
    async initialize(): Promise<void> {
      if (initialized) return
      const plugin = await loadPlugin()
      const platform = provider.getPlatform()
      const apiKey =
        platform === 'ios'
          ? (config.iosApiKey ?? config.apiKey)
          : platform === 'android'
            ? (config.androidApiKey ?? config.apiKey)
            : (config.apiKey ?? config.iosApiKey ?? config.androidApiKey)

      if (!apiKey) {
        throw new Error(
          `${t('iap.error.E_SETUP', undefined, { defaultValue: 'Failed to set up in-app purchases.' })} Missing RevenueCat API key for platform "${platform}".`,
        )
      }

      await plugin.configure({
        apiKey,
        ...(config.appUserId ? { appUserID: config.appUserId } : {}),
      })

      if (typeof plugin.addCustomerInfoUpdateListener === 'function') {
        customerListenerId = await plugin.addCustomerInfoUpdateListener((info) => {
          applyCustomerInfo(info)
        })
      }

      initialized = true
      emit('ready', undefined)
    },

    register(defs: ProductDefinition[]): void {
      for (const def of defs) {
        definitions.set(def.id, def)
        aliasToId.set(def.alias, def.id)
        if (!products.has(def.id)) {
          products.set(def.id, {
            id: def.id,
            alias: def.alias,
            type: def.type,
            state: 'registered',
            title: def.alias,
            description: '',
            price: '',
            priceMicros: 0,
            currency: 'USD',
            canPurchase: false,
            owned: false,
            group: def.group,
          })
        }
      }
    },

    async refresh(): Promise<void> {
      const plugin = await loadPlugin()
      const ids = [...definitions.keys()]
      if (ids.length > 0) {
        const { products: fetched } = await plugin.getProducts({ productIdentifiers: ids })
        for (const sp of fetched) {
          rawStoreProducts.set(sp.identifier, sp)
          const existing = products.get(sp.identifier)
          const def = definitions.get(sp.identifier)
          const updated: Product = {
            id: sp.identifier,
            alias: existing?.alias ?? def?.alias ?? sp.identifier,
            type: existing?.type ?? def?.type ?? 'subscription',
            state: existing?.owned ? 'owned' : 'valid',
            title: sp.title,
            description: sp.description,
            price: sp.priceString,
            priceMicros: Math.round(sp.price * 1_000_000),
            currency: sp.currencyCode,
            canPurchase: true,
            owned: existing?.owned ?? false,
            transaction: existing?.transaction,
            subscriptionPeriod: parseSubscriptionPeriod(sp.subscriptionPeriod),
            introPrice: sp.introPrice?.priceString,
            group: existing?.group ?? def?.group,
            raw: sp,
          }
          products.set(sp.identifier, updated)
          emit('product-updated', updated)
          emitProductEvent('updated', updated)
        }
      }

      const { customerInfo } = await plugin.getCustomerInfo()
      applyCustomerInfo(customerInfo)
    },

    get(idOrAlias: string): Product | undefined {
      return products.get(resolveId(idOrAlias))
    },

    getAll(): Product[] {
      return [...products.values()]
    },

    canPurchase(idOrAlias: string): boolean {
      const product = provider.get(idOrAlias)
      return Boolean(product?.canPurchase)
    },

    async order(idOrAlias: string): Promise<PurchaseResult> {
      const id = resolveId(idOrAlias)
      const product = products.get(id)
      const storeProduct = rawStoreProducts.get(id)

      if (!product || !storeProduct) {
        const error: IAPError = {
          code: 'PRODUCT_NOT_FOUND',
          message: `Product "${idOrAlias}" is not loaded. Call register() and refresh() first.`,
          productId: id,
        }
        emitProductError(idOrAlias, error)
        return { success: false, error }
      }

      const plugin = await loadPlugin()
      product.state = 'initiated'
      emit('product-updated', product)
      emitProductEvent('updated', product)

      try {
        const result = await plugin.purchaseStoreProduct({ product: storeProduct })
        const txId = result.transaction?.transactionIdentifier ?? `rc-${id}-${Date.now()}`
        const transaction: Transaction = {
          id: txId,
          purchaseTime: result.transaction?.purchaseDate
            ? new Date(result.transaction.purchaseDate)
            : new Date(),
          isValid: true,
          raw: result.transaction ?? result.customerInfo,
        }

        product.transaction = transaction
        product.state = 'approved'
        product.owned = true
        emit('approved', product)
        emitProductEvent('approved', product)

        applyCustomerInfo(result.customerInfo)
        provider.finish(product)

        return { success: true, product, transaction }
      } catch (err) {
        if (isPurchaseCancelled(err)) {
          product.state = 'cancelled'
          emit('cancelled', product)
          emitProductEvent('cancelled', product)
          const error: IAPError = {
            code: 'CANCELLED',
            message: t('iap.error.E_CANCELLED', undefined, {
              defaultValue: 'Purchase was cancelled.',
            }),
            productId: id,
            raw: err,
          }
          return { success: false, product, error }
        }

        product.state = 'valid'
        const error: IAPError = {
          code:
            err && typeof err === 'object' && 'code' in err
              ? String((err as { code: unknown }).code)
              : 'PURCHASE_FAILED',
          message: err instanceof Error ? err.message : String(err),
          productId: id,
          raw: err,
        }
        logger.warn('RevenueCat purchase failed', error)
        emitProductError(id, error)
        return { success: false, product, error }
      }
    },

    finish(product: Product): void {
      product.state = product.owned ? 'owned' : 'finished'
      emit('finished', product)
      emitProductEvent('finished', product)
    },

    async verify(
      product: Product,
      verifyUrl: string,
      additionalData?: Record<string, unknown>,
    ): Promise<VerificationResult> {
      const fetchFn = config.fetch ?? globalThis.fetch
      const response = await fetchFn(verifyUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          productId: product.id,
          alias: product.alias,
          platform: provider.getPlatform(),
          transaction: product.transaction,
          ...additionalData,
        }),
      })

      const data = (await response.json()) as {
        valid?: boolean
        isActive?: boolean
        expirationTime?: string
        plan?: string
      }

      return {
        valid: response.ok && data.valid !== false,
        isActive: data.isActive,
        expirationTime: data.expirationTime ? new Date(data.expirationTime) : undefined,
        plan: data.plan,
        data,
      }
    },

    async restore(): Promise<Product[]> {
      const plugin = await loadPlugin()
      const { customerInfo } = await plugin.restorePurchases()
      applyCustomerInfo(customerInfo)
      const owned = [...products.values()].filter((p) => p.owned)
      emit('restored', owned)
      return owned
    },

    manageSubscriptions(): void {
      void loadPlugin()
        .then(async (plugin) => {
          if (typeof plugin.showManageSubscriptions === 'function') {
            await plugin.showManageSubscriptions()
            return
          }
          if (lastManagementUrl && typeof globalThis.window?.open === 'function') {
            globalThis.window.open(lastManagementUrl, '_blank')
          }
        })
        .catch((error) => {
          logger.warn('Failed to open subscription management page', error)
        })
    },

    when(idOrAlias: string) {
      const key = resolveId(idOrAlias)
      const bucket = getProductBucket(key)
      return {
        updated: (handler: ProductEventHandler) => {
          bucket.updated.add(handler)
        },
        approved: (handler: ProductEventHandler) => {
          bucket.approved.add(handler)
        },
        finished: (handler: ProductEventHandler) => {
          bucket.finished.add(handler)
        },
        cancelled: (handler: ProductEventHandler) => {
          bucket.cancelled.add(handler)
        },
        error: (handler: ErrorEventHandler) => {
          bucket.error.add(handler)
        },
      }
    },

    on(event: IAPEvent, handler: IAPEventHandler): () => void {
      let set = eventListeners.get(event)
      if (!set) {
        set = new Set()
        eventListeners.set(event, set)
      }
      set.add(handler)
      return () => {
        set?.delete(handler)
      }
    },

    off(handler: IAPEventHandler): void {
      for (const set of eventListeners.values()) {
        set.delete(handler)
      }
    },

    getPlatform(): 'ios' | 'android' | 'web' | 'unknown' {
      return detectPlatformSync(config.platform)
    },

    isAvailable(): boolean {
      const platform = provider.getPlatform()
      return platform === 'ios' || platform === 'android'
    },

    destroy(): void {
      if (customerListenerId) {
        const listenerId = customerListenerId
        customerListenerId = undefined
        void loadPlugin()
          .then((plugin) =>
            plugin.removeCustomerInfoUpdateListener?.({ listenerToRemove: listenerId }),
          )
          .catch((_error) => {
            // Best-effort listener cleanup during destroy.
          })
      }
      eventListeners.clear()
      productListeners.clear()
      initialized = false
    },
  }

  return provider
}
