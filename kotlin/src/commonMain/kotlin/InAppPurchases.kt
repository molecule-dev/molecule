@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.math.roundToLong
import kotlin.time.Clock
import kotlin.time.Instant

/** In-app purchase product category (`@molecule/app-iap`). */
enum class IapProductType(
  val wire: String,
) {
  Consumable("consumable"),
  NonConsumable("non-consumable"),
  Subscription("subscription"),
}

/** Purchase lifecycle state of an in-app product (`@molecule/app-iap`). */
enum class IapProductState(
  val wire: String,
) {
  Registered("registered"),
  Valid("valid"),
  Invalid("invalid"),
  Requested("requested"),
  Initiated("initiated"),
  Approved("approved"),
  Finished("finished"),
  Owned("owned"),
  Cancelled("cancelled"),
  Downloading("downloading"),
}

/** Subscription billing interval (`@molecule/app-iap`). */
enum class IapSubscriptionPeriod(
  val wire: String,
) {
  Weekly("weekly"),
  Monthly("monthly"),
  Yearly("yearly"),
  Lifetime("lifetime"),
}

/** Runtime platform reported by an IAP provider. */
enum class IapPlatform(
  val wire: String,
) {
  Ios("ios"),
  Android("android"),
  Web("web"),
  Unknown("unknown"),
}

/** Lifecycle events emitted by an IAP provider (`@molecule/app-iap`). */
enum class IapEvent(
  val wire: String,
) {
  Ready("ready"),
  ProductUpdated("product-updated"),
  Approved("approved"),
  Finished("finished"),
  Cancelled("cancelled"),
  Error("error"),
  Pending("pending"),
  Expired("expired"),
  Restored("restored"),
}

/** Product definition passed to [IapProvider.register]. */
data class IapProductDefinition(
  val id: String,
  val alias: String,
  val type: IapProductType,
  val group: String? = null,
)

/** Purchase transaction record (`@molecule/app-iap`). */
data class IapTransaction(
  val id: String,
  val receipt: String? = null,
  val appStoreReceipt: String? = null,
  val purchaseToken: String? = null,
  val purchaseTime: Instant? = null,
  val expirationTime: Instant? = null,
  val isValid: Boolean? = null,
  val isSandbox: Boolean = false,
  val raw: Any? = null,
)

/** Full in-app product state and pricing metadata (`@molecule/app-iap`). */
data class IapProduct(
  val id: String,
  val alias: String,
  val type: IapProductType,
  val state: IapProductState,
  val title: String,
  val description: String,
  val price: String,
  val priceMicros: Long,
  val currency: String,
  val canPurchase: Boolean,
  val owned: Boolean,
  val transaction: IapTransaction? = null,
  val subscriptionPeriod: IapSubscriptionPeriod? = null,
  val introPrice: String? = null,
  val trialPeriodDays: Int? = null,
  val group: String? = null,
  val raw: Any? = null,
)

/** Structured in-app purchase error (`@molecule/app-iap`). */
data class IapError(
  val code: String,
  val message: String,
  val productId: String? = null,
  val raw: Any? = null,
)

/** Outcome of an in-app purchase attempt (`@molecule/app-iap`). */
data class IapPurchaseResult(
  val success: Boolean,
  val product: IapProduct? = null,
  val transaction: IapTransaction? = null,
  val error: IapError? = null,
)

/** Server-side receipt verification result (`@molecule/app-iap`). */
data class IapVerificationResult(
  val valid: Boolean,
  val expirationTime: Instant? = null,
  val isActive: Boolean? = null,
  val plan: String? = null,
  val isSandbox: Boolean = false,
  val data: JsonObject? = null,
)

/** Product-scoped event listener registration handle returned by [IapProvider.whenProduct]. */
data class IapProductEventSubscription(
  val updated: ((IapProduct) -> Unit) -> Unit,
  val approved: ((IapProduct) -> Unit) -> Unit,
  val finished: ((IapProduct) -> Unit) -> Unit,
  val cancelled: ((IapProduct) -> Unit) -> Unit,
  val error: ((IapError) -> Unit) -> Unit,
)

/** Default English error messages for recognized `@molecule/app-iap` error codes. */
val IAP_ERROR_MESSAGES: Map<String, String> =
  mapOf(
    "E_UNKNOWN" to "An unknown error occurred.",
    "E_NOT_AVAILABLE" to "In-app purchases are not available.",
    "E_USER_CANCELLED" to "Purchase was cancelled.",
    "E_ITEM_UNAVAILABLE" to "This item is not available for purchase.",
    "E_NETWORK" to "Network error.",
    "E_SERVICE_ERROR" to "The store service encountered an error.",
    "E_ALREADY_OWNED" to "You already own this item.",
    "E_NOT_OWNED" to "You do not own this item.",
    "E_VERIFICATION_FAILED" to "Purchase verification failed.",
    "E_DEFERRED" to "Purchase requires approval.",
  )

/** Resolves a user-friendly localized message for an [IapError], string, or unknown error. */
fun getIapErrorMessage(
  error: Any?,
  translate: ((key: String, fallback: String) -> String)? = null,
): String {
  if (error is IapError) {
    val defaultMsg = IAP_ERROR_MESSAGES[error.code]
    if (defaultMsg != null) {
      return translate?.invoke("iap.error.${error.code}", defaultMsg) ?: defaultMsg
    }
    if (error.message.isNotEmpty()) return error.message
  }
  if (error is String && error.isNotEmpty()) return error
  val unknownDefault = IAP_ERROR_MESSAGES.getValue("E_UNKNOWN")
  return translate?.invoke("iap.error.E_UNKNOWN", unknownDefault) ?: unknownDefault
}

/** Parses an ISO-8601 duration string (e.g. `P1W`, `P1M`, `P1Y`) into an [IapSubscriptionPeriod]. */
fun parseIapSubscriptionPeriod(period: String?): IapSubscriptionPeriod? {
  if (period.isNullOrBlank()) return null
  val normalized = period.uppercase()
  return when {
    "W" in normalized -> IapSubscriptionPeriod.Weekly
    "M" in normalized -> IapSubscriptionPeriod.Monthly
    "Y" in normalized -> IapSubscriptionPeriod.Yearly
    else -> null
  }
}

/** In-App Purchases provider contract (`@molecule/app-iap`). */
interface IapProvider {
  suspend fun initialize()

  fun register(products: List<IapProductDefinition>)

  suspend fun refresh()

  fun get(idOrAlias: String): IapProduct?

  fun getAll(): List<IapProduct>

  fun canPurchase(idOrAlias: String): Boolean

  suspend fun order(idOrAlias: String): IapPurchaseResult

  fun finish(product: IapProduct)

  suspend fun verify(
    product: IapProduct,
    verifyUrl: String,
    additionalData: Map<String, String> = emptyMap(),
  ): IapVerificationResult

  suspend fun restore(): List<IapProduct>

  suspend fun manageSubscriptions()

  fun whenProduct(idOrAlias: String): IapProductEventSubscription

  fun on(
    event: IapEvent,
    handler: (Any?) -> Unit,
  ): () -> Unit

  fun off(handler: (Any?) -> Unit)

  fun getPlatform(): IapPlatform

  fun isAvailable(): Boolean

  fun destroy()
}

/** Registry bond key for `@molecule/app-iap`. */
val iapKey = Key<IapProvider>("iap")

/** Returns the bonded IAP provider, auto-bonding [NoopIapProvider] if unbonded. */
fun Registry.iapProvider(): IapProvider = get(iapKey) ?: NoopIapProvider().also { bond(iapKey, it) }

/** No-op fallback IAP provider for web/unsupported environments (`@molecule/app-iap`). */
class NoopIapProvider : IapProvider {
  private val productsByKey = linkedMapOf<String, IapProduct>()
  private val listeners = linkedMapOf<IapEvent, MutableList<(Any?) -> Unit>>()

  override suspend fun initialize() = Unit

  override fun register(products: List<IapProductDefinition>) {
    for (def in products) {
      val product =
        IapProduct(
          id = def.id,
          alias = def.alias,
          type = def.type,
          state = IapProductState.Registered,
          title = def.alias,
          description = "",
          price = "",
          priceMicros = 0L,
          currency = "USD",
          canPurchase = false,
          owned = false,
          group = def.group,
        )
      productsByKey[def.id] = product
      productsByKey[def.alias] = product
    }
  }

  override suspend fun refresh() = Unit

  override fun get(idOrAlias: String): IapProduct? = productsByKey[idOrAlias]

  override fun getAll(): List<IapProduct> = productsByKey.values.distinctBy { it.id }

  override fun canPurchase(idOrAlias: String): Boolean = false

  override suspend fun order(idOrAlias: String): IapPurchaseResult =
    IapPurchaseResult(
      success = false,
      error =
        IapError(
          code = "E_NOT_AVAILABLE",
          message = IAP_ERROR_MESSAGES.getValue("E_NOT_AVAILABLE"),
          productId = idOrAlias,
        ),
    )

  override fun finish(product: IapProduct) = Unit

  override suspend fun verify(
    product: IapProduct,
    verifyUrl: String,
    additionalData: Map<String, String>,
  ): IapVerificationResult = IapVerificationResult(valid = false)

  override suspend fun restore(): List<IapProduct> = emptyList()

  override suspend fun manageSubscriptions() = Unit

  override fun whenProduct(idOrAlias: String): IapProductEventSubscription =
    IapProductEventSubscription(
      updated = {},
      approved = {},
      finished = {},
      cancelled = {},
      error = {},
    )

  override fun on(
    event: IapEvent,
    handler: (Any?) -> Unit,
  ): () -> Unit {
    val list = listeners.getOrPut(event) { mutableListOf() }
    if (handler !in list) list.add(handler)
    return { list.remove(handler) }
  }

  override fun off(handler: (Any?) -> Unit) {
    listeners.values.forEach { it.remove(handler) }
  }

  override fun getPlatform(): IapPlatform = IapPlatform.Web

  override fun isAvailable(): Boolean = false

  override fun destroy() {
    listeners.clear()
    productsByKey.clear()
  }
}

// ============================================================================
// @molecule/app-iap-revenuecat
// ============================================================================

/** RevenueCat package billing cadence type. */
enum class RevenueCatPackageType(
  val wire: String,
) {
  Lifetime("LIFETIME"),
  Annual("ANNUAL"),
  SixMonth("SIX_MONTH"),
  ThreeMonth("THREE_MONTH"),
  TwoMonth("TWO_MONTH"),
  Monthly("MONTHLY"),
  Weekly("WEEKLY"),
  Custom("CUSTOM"),
  Unknown("UNKNOWN"),
}

/** Introductory / trial pricing details for a RevenueCat store product. */
data class RevenueCatIntroPrice(
  val priceString: String? = null,
  val periodNumberOfUnits: Int? = null,
  val periodUnit: String? = null,
)

/** Store product returned by the RevenueCat Purchases plugin. */
data class RevenueCatStoreProduct(
  val identifier: String,
  val description: String,
  val title: String,
  val price: Double,
  val priceString: String,
  val currencyCode: String,
  val subscriptionPeriod: String? = null,
  val introPrice: RevenueCatIntroPrice? = null,
)

/** A purchasable package belonging to a RevenueCat offering. */
data class RevenueCatPackage(
  val identifier: String,
  val packageType: RevenueCatPackageType,
  val storeProduct: RevenueCatStoreProduct,
  val offeringIdentifier: String,
)

/** A RevenueCat offering grouping packages presented in a paywall. */
data class RevenueCatOffering(
  val identifier: String,
  val serverDescription: String = "",
  val availablePackages: List<RevenueCatPackage> = emptyList(),
  val metadata: Map<String, String> = emptyMap(),
) {
  val lifetime: RevenueCatPackage?
    get() = availablePackages.firstOrNull { it.packageType == RevenueCatPackageType.Lifetime }

  val annual: RevenueCatPackage?
    get() = availablePackages.firstOrNull { it.packageType == RevenueCatPackageType.Annual }

  val monthly: RevenueCatPackage?
    get() = availablePackages.firstOrNull { it.packageType == RevenueCatPackageType.Monthly }

  val weekly: RevenueCatPackage?
    get() = availablePackages.firstOrNull { it.packageType == RevenueCatPackageType.Weekly }
}

/** Catalog of RevenueCat offerings. */
data class RevenueCatOfferings(
  val current: RevenueCatOffering? = null,
  val all: Map<String, RevenueCatOffering> = emptyMap(),
)

/** Entitlement state returned within [RevenueCatCustomerInfo]. */
data class RevenueCatEntitlementInfo(
  val identifier: String,
  val productIdentifier: String,
  val isActive: Boolean = true,
  val willRenew: Boolean = true,
  val periodType: String = "NORMAL",
  val latestPurchaseDate: String? = null,
  val originalPurchaseDate: String? = null,
  val expirationDate: String? = null,
  val isSandbox: Boolean = false,
  val store: String = "APP_STORE",
)

/** Customer entitlement and subscription snapshot from RevenueCat. */
data class RevenueCatCustomerInfo(
  val activeSubscriptions: List<String> = emptyList(),
  val allPurchasedProductIdentifiers: List<String> = emptyList(),
  val activeEntitlements: Map<String, RevenueCatEntitlementInfo> = emptyMap(),
  val allEntitlements: Map<String, RevenueCatEntitlementInfo> = emptyMap(),
  val managementUrl: String? = null,
  val originalAppUserId: String? = null,
)

/** Response from a RevenueCat store purchase call. */
data class RevenueCatPurchaseResponse(
  val customerInfo: RevenueCatCustomerInfo,
  val productIdentifier: String? = null,
  val transactionIdentifier: String? = null,
  val purchaseDate: String? = null,
  val isSandbox: Boolean = false,
)

/** Exception thrown by a RevenueCat plugin on cancellation or store error. */
class RevenueCatPurchaseException(
  val code: String,
  override val message: String,
  val userCancelled: Boolean = false,
) : Exception(message)

/** Structural contract for `@revenuecat/purchases-capacitor`'s `Purchases` plugin. */
interface RevenueCatPurchasesPlugin {
  suspend fun configure(
    apiKey: String,
    appUserId: String? = null,
  )

  suspend fun logIn(appUserId: String): RevenueCatCustomerInfo

  suspend fun logOut(): RevenueCatCustomerInfo

  suspend fun getProducts(productIdentifiers: List<String>): List<RevenueCatStoreProduct>

  suspend fun getOfferings(): RevenueCatOfferings = RevenueCatOfferings()

  suspend fun purchaseStoreProduct(product: RevenueCatStoreProduct): RevenueCatPurchaseResponse

  suspend fun purchasePackage(pkg: RevenueCatPackage): RevenueCatPurchaseResponse = purchaseStoreProduct(pkg.storeProduct)

  suspend fun restorePurchases(): RevenueCatCustomerInfo

  suspend fun getCustomerInfo(): RevenueCatCustomerInfo

  suspend fun showManageSubscriptions(): Boolean = false

  fun addCustomerInfoUpdateListener(listener: (RevenueCatCustomerInfo) -> Unit): String? = null

  fun removeCustomerInfoUpdateListener(listenerId: String) {}
}

/** HTTP response wrapper for server-side receipt verification. */
data class IapVerificationHttpResponse(
  val ok: Boolean,
  val body: JsonObject,
)

/** Transport abstraction for POSTing receipt verification payloads. */
fun interface IapReceiptVerifier {
  suspend fun verify(
    verifyUrl: String,
    payload: JsonObject,
  ): IapVerificationHttpResponse
}

/** Configuration for [RevenueCatIapProvider] (`@molecule/app-iap-revenuecat`). */
data class RevenueCatIapConfig(
  val apiKey: String? = null,
  val iosApiKey: String? = null,
  val androidApiKey: String? = null,
  val appUserId: String? = null,
  val platform: IapPlatform = IapPlatform.Unknown,
  val plugin: RevenueCatPurchasesPlugin? = null,
  val verifier: IapReceiptVerifier? = null,
  val openUrl: ((String) -> Unit)? = null,
  val clock: () -> Instant = { Clock.System.now() },
)

private class ProductListenerBucket {
  val updated = mutableListOf<(IapProduct) -> Unit>()
  val approved = mutableListOf<(IapProduct) -> Unit>()
  val finished = mutableListOf<(IapProduct) -> Unit>()
  val cancelled = mutableListOf<(IapProduct) -> Unit>()
  val error = mutableListOf<(IapError) -> Unit>()
}

private fun parseInstantOrNull(iso: String?): Instant? = if (iso.isNullOrBlank()) null else runCatching { Instant.parse(iso) }.getOrNull()

private fun introTrialDays(intro: RevenueCatIntroPrice?): Int? {
  val units = intro?.periodNumberOfUnits ?: return null
  if (units <= 0) return null
  return when (intro.periodUnit?.uppercase()) {
    "DAY", "DAYS" -> units
    "WEEK", "WEEKS" -> units * 7
    "MONTH", "MONTHS" -> units * 30
    "YEAR", "YEARS" -> units * 365
    else -> null
  }
}

private fun isRevenueCatCancelled(error: Throwable): Boolean {
  if (error is RevenueCatPurchaseException) {
    if (error.userCancelled) return true
    if (error.code == "1" || error.code == "PURCHASE_CANCELLED_ERROR") return true
  }
  return error.message?.contains("cancel", ignoreCase = true) == true
}

/**
 * RevenueCat implementation of [IapProvider] (`@molecule/app-iap-revenuecat`).
 * Manages offerings, packages, entitlements, purchase/restore flows, customer info updates,
 * subscription expiration transitions, and sandbox flags.
 */
class RevenueCatIapProvider(
  val config: RevenueCatIapConfig = RevenueCatIapConfig(),
) : IapProvider {
  private val definitions = linkedMapOf<String, IapProductDefinition>()
  private val aliasToId = linkedMapOf<String, String>()
  private val products = linkedMapOf<String, IapProduct>()
  private val rawStoreProducts = linkedMapOf<String, RevenueCatStoreProduct>()
  private val eventListeners = linkedMapOf<IapEvent, MutableList<(Any?) -> Unit>>()
  private val productListeners = linkedMapOf<String, ProductListenerBucket>()

  private var initialized: Boolean = false
  private var customerListenerId: String? = null
  private var lastManagementUrl: String? = null
  private var latestCustomerInfo: RevenueCatCustomerInfo? = null

  private fun requirePlugin(): RevenueCatPurchasesPlugin =
    config.plugin
      ?: error("`@revenuecat/purchases-capacitor` plugin is required but not configured.")

  private fun resolveId(idOrAlias: String): String = aliasToId[idOrAlias] ?: idOrAlias

  private fun bucketFor(id: String): ProductListenerBucket = productListeners.getOrPut(id) { ProductListenerBucket() }

  private fun emit(
    event: IapEvent,
    data: Any?,
  ) {
    eventListeners[event]?.toList()?.forEach { it(data) }
  }

  private fun emitProductEvent(
    product: IapProduct,
    select: (ProductListenerBucket) -> List<(IapProduct) -> Unit>,
  ) {
    for (key in setOf(product.id, product.alias)) {
      val bucket = productListeners[key] ?: continue
      select(bucket).toList().forEach { it(product) }
    }
  }

  private fun emitProductError(
    idOrAlias: String?,
    error: IapError,
  ) {
    if (idOrAlias != null) {
      val product = products[resolveId(idOrAlias)]
      val keys =
        buildSet {
          add(idOrAlias)
          if (product != null) {
            add(product.id)
            add(product.alias)
          }
        }
      for (key in keys) {
        productListeners[key]?.error?.toList()?.forEach { it(error) }
      }
    }
    emit(IapEvent.Error, error)
  }

  /** True if the entitlement has an expiration date at or before [now]. */
  fun isEntitlementExpired(
    entitlement: RevenueCatEntitlementInfo,
    now: Instant = config.clock(),
  ): Boolean {
    val exp = parseInstantOrNull(entitlement.expirationDate) ?: return false
    return exp <= now
  }

  /** True if the named entitlement is active and not expired at [now]. */
  fun hasActiveEntitlement(
    entitlementId: String,
    now: Instant = config.clock(),
  ): Boolean {
    val ent = latestCustomerInfo?.activeEntitlements?.get(entitlementId) ?: return false
    return ent.isActive && !isEntitlementExpired(ent, now)
  }

  /** True if the named entitlement (active or historical) originated in a sandbox environment. */
  fun isSandboxEntitlement(entitlementId: String): Boolean {
    val info = latestCustomerInfo ?: return false
    val ent = info.activeEntitlements[entitlementId] ?: info.allEntitlements[entitlementId] ?: return false
    return ent.isSandbox
  }

  /** Returns the latest cached customer info snapshot, if any. */
  fun cachedCustomerInfo(): RevenueCatCustomerInfo? = latestCustomerInfo

  /** Applies a [RevenueCatCustomerInfo] update to product ownership, expiration, and sandbox state. */
  fun applyCustomerInfo(info: RevenueCatCustomerInfo) {
    latestCustomerInfo = info
    if (!info.managementUrl.isNullOrBlank()) {
      lastManagementUrl = info.managementUrl
    }
    val now = config.clock()
    val validActiveEntitlements =
      info.activeEntitlements.values.filter { it.isActive && !isEntitlementExpired(it, now) }

    val activeSubSet = info.activeSubscriptions.toMutableSet()
    val nonConsumableOwnedSet = info.allPurchasedProductIdentifiers.toMutableSet()

    // Remove subscriptions whose entitlement is explicitly expired.
    val expiredProductIds =
      (info.activeEntitlements.values + info.allEntitlements.values)
        .filter { !it.isActive || isEntitlementExpired(it, now) }
        .map { it.productIdentifier }
        .toSet()
    val activeEntProductIds = validActiveEntitlements.map { it.productIdentifier }.toSet()
    for (expiredId in expiredProductIds) {
      if (expiredId !in activeEntProductIds) {
        activeSubSet.remove(expiredId)
      }
    }
    for (ent in validActiveEntitlements) {
      activeSubSet.add(ent.productIdentifier)
      nonConsumableOwnedSet.add(ent.productIdentifier)
    }

    for (productId in products.keys.toList()) {
      val existing = products[productId] ?: continue
      val isOwned =
        if (existing.type == IapProductType.NonConsumable) {
          existing.id in nonConsumableOwnedSet
        } else {
          existing.id in activeSubSet
        }
      val matchingEnt = validActiveEntitlements.firstOrNull { it.productIdentifier == existing.id }
      val changed = existing.owned != isOwned
      var nextState = existing.state
      var nextTransaction = existing.transaction
      var expiredNow = false

      if (isOwned) {
        nextState = IapProductState.Owned
        if (matchingEnt != null) {
          nextTransaction =
            IapTransaction(
              id = existing.transaction?.id ?: "rc-${existing.id}",
              receipt = existing.transaction?.receipt,
              appStoreReceipt = existing.transaction?.appStoreReceipt,
              purchaseToken = existing.transaction?.purchaseToken,
              purchaseTime = parseInstantOrNull(matchingEnt.latestPurchaseDate) ?: existing.transaction?.purchaseTime,
              expirationTime = parseInstantOrNull(matchingEnt.expirationDate) ?: existing.transaction?.expirationTime,
              isValid = true,
              isSandbox = matchingEnt.isSandbox || (existing.transaction?.isSandbox == true),
              raw = matchingEnt,
            )
        }
      } else if (existing.state == IapProductState.Owned || existing.owned) {
        nextState = if (existing.id in rawStoreProducts) IapProductState.Valid else IapProductState.Registered
        expiredNow = true
      }

      val updated = existing.copy(owned = isOwned, state = nextState, transaction = nextTransaction)
      products[productId] = updated
      if (expiredNow) {
        emit(IapEvent.Expired, updated)
      }
      if (changed) {
        emit(IapEvent.ProductUpdated, updated)
        emitProductEvent(updated) { it.updated }
      }
    }
  }

  override suspend fun initialize() {
    if (initialized) return
    val plugin = requirePlugin()
    val platform = getPlatform()
    val apiKey =
      when (platform) {
        IapPlatform.Ios -> config.iosApiKey ?: config.apiKey
        IapPlatform.Android -> config.androidApiKey ?: config.apiKey
        else -> config.apiKey ?: config.iosApiKey ?: config.androidApiKey
      }
    check(!apiKey.isNullOrBlank()) {
      "Failed to set up in-app purchases. Missing RevenueCat API key for platform \"${platform.wire}\"."
    }
    plugin.configure(apiKey = apiKey, appUserId = config.appUserId)
    customerListenerId = plugin.addCustomerInfoUpdateListener { info -> applyCustomerInfo(info) }
    initialized = true
    emit(IapEvent.Ready, null)
  }

  override fun register(products: List<IapProductDefinition>) {
    for (def in products) {
      definitions[def.id] = def
      aliasToId[def.alias] = def.id
      if (def.id !in this.products) {
        this.products[def.id] =
          IapProduct(
            id = def.id,
            alias = def.alias,
            type = def.type,
            state = IapProductState.Registered,
            title = def.alias,
            description = "",
            price = "",
            priceMicros = 0L,
            currency = "USD",
            canPurchase = false,
            owned = false,
            group = def.group,
          )
      }
    }
  }

  override suspend fun refresh() {
    val plugin = requirePlugin()
    val ids = definitions.keys.toList()
    if (ids.isNotEmpty()) {
      val fetched = plugin.getProducts(ids)
      for (sp in fetched) {
        upsertStoreProduct(sp)
      }
    }
    val customerInfo = plugin.getCustomerInfo()
    applyCustomerInfo(customerInfo)
  }

  private fun upsertStoreProduct(sp: RevenueCatStoreProduct): IapProduct {
    rawStoreProducts[sp.identifier] = sp
    val existing = products[sp.identifier]
    val def = definitions[sp.identifier]
    val updated =
      IapProduct(
        id = sp.identifier,
        alias = existing?.alias ?: def?.alias ?: sp.identifier,
        type = existing?.type ?: def?.type ?: IapProductType.Subscription,
        state = if (existing?.owned == true) IapProductState.Owned else IapProductState.Valid,
        title = sp.title,
        description = sp.description,
        price = sp.priceString,
        priceMicros = (sp.price * 1_000_000.0).roundToLong(),
        currency = sp.currencyCode,
        canPurchase = true,
        owned = existing?.owned ?: false,
        transaction = existing?.transaction,
        subscriptionPeriod = parseIapSubscriptionPeriod(sp.subscriptionPeriod),
        introPrice = sp.introPrice?.priceString,
        trialPeriodDays = introTrialDays(sp.introPrice),
        group = existing?.group ?: def?.group,
        raw = sp,
      )
    products[sp.identifier] = updated
    emit(IapEvent.ProductUpdated, updated)
    emitProductEvent(updated) { it.updated }
    return updated
  }

  /** Fetches available RevenueCat offerings and hydrates their store products into the catalog. */
  suspend fun getOfferings(): RevenueCatOfferings {
    val plugin = requirePlugin()
    val offerings = plugin.getOfferings()
    val allOfferings =
      buildList {
        offerings.current?.let { add(it) }
        addAll(offerings.all.values)
      }
    for (offering in allOfferings) {
      for (pkg in offering.availablePackages) {
        if (pkg.storeProduct.identifier !in rawStoreProducts) {
          upsertStoreProduct(pkg.storeProduct)
        }
      }
    }
    return offerings
  }

  /** Purchases a RevenueCat offering package directly. */
  suspend fun purchasePackage(pkg: RevenueCatPackage): IapPurchaseResult {
    val sp = pkg.storeProduct
    if (sp.identifier !in products) {
      upsertStoreProduct(sp)
    } else if (sp.identifier !in rawStoreProducts) {
      rawStoreProducts[sp.identifier] = sp
    }
    return executePurchase(sp.identifier) { plugin -> plugin.purchasePackage(pkg) }
  }

  /** Fetches the latest customer info snapshot from RevenueCat and applies it. */
  suspend fun getCustomerInfo(): RevenueCatCustomerInfo {
    val info = requirePlugin().getCustomerInfo()
    applyCustomerInfo(info)
    return info
  }

  /** Identifies a user with RevenueCat and syncs entitlements. */
  suspend fun logIn(appUserId: String): RevenueCatCustomerInfo {
    val info = requirePlugin().logIn(appUserId)
    applyCustomerInfo(info)
    return info
  }

  /** Logs out the current identified user and resets to an anonymous RevenueCat user. */
  suspend fun logOut(): RevenueCatCustomerInfo {
    val info = requirePlugin().logOut()
    applyCustomerInfo(info)
    return info
  }

  override fun get(idOrAlias: String): IapProduct? = products[resolveId(idOrAlias)]

  override fun getAll(): List<IapProduct> = products.values.toList()

  override fun canPurchase(idOrAlias: String): Boolean = get(idOrAlias)?.canPurchase == true

  override suspend fun order(idOrAlias: String): IapPurchaseResult {
    val id = resolveId(idOrAlias)
    val product = products[id]
    val storeProduct = rawStoreProducts[id]
    if (product == null || storeProduct == null) {
      val error =
        IapError(
          code = "PRODUCT_NOT_FOUND",
          message = "Product \"$idOrAlias\" is not loaded. Call register() and refresh() first.",
          productId = id,
        )
      emitProductError(idOrAlias, error)
      return IapPurchaseResult(success = false, error = error)
    }
    return executePurchase(id) { plugin -> plugin.purchaseStoreProduct(storeProduct) }
  }

  private suspend fun executePurchase(
    id: String,
    call: suspend (RevenueCatPurchasesPlugin) -> RevenueCatPurchaseResponse,
  ): IapPurchaseResult {
    val plugin = requirePlugin()
    val current = products[id] ?: error("Product $id missing from catalog.")
    val initiated = current.copy(state = IapProductState.Initiated)
    products[id] = initiated
    emit(IapEvent.ProductUpdated, initiated)
    emitProductEvent(initiated) { it.updated }

    return try {
      val response = call(plugin)
      val txId = response.transactionIdentifier ?: "rc-$id-${config.clock().toEpochMilliseconds()}"
      val matchingEnt =
        response.customerInfo.activeEntitlements.values
          .firstOrNull { it.productIdentifier == id }
      val isSandbox = response.isSandbox || (matchingEnt?.isSandbox == true)
      val tx =
        IapTransaction(
          id = txId,
          purchaseTime = parseInstantOrNull(response.purchaseDate) ?: config.clock(),
          expirationTime = parseInstantOrNull(matchingEnt?.expirationDate),
          isValid = true,
          isSandbox = isSandbox,
          raw = response,
        )
      val approved = initiated.copy(transaction = tx, state = IapProductState.Approved, owned = true)
      products[id] = approved
      emit(IapEvent.Approved, approved)
      emitProductEvent(approved) { it.approved }

      applyCustomerInfo(response.customerInfo)
      val latest = products[id] ?: approved
      finish(latest)
      val finished = products[id] ?: latest
      IapPurchaseResult(success = true, product = finished, transaction = finished.transaction ?: tx)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (err: Exception) {
      if (isRevenueCatCancelled(err)) {
        val cancelledProduct = initiated.copy(state = IapProductState.Cancelled)
        products[id] = cancelledProduct
        emit(IapEvent.Cancelled, cancelledProduct)
        emitProductEvent(cancelledProduct) { it.cancelled }
        val error =
          IapError(
            code = "CANCELLED",
            message = "Purchase was cancelled.",
            productId = id,
            raw = err,
          )
        return IapPurchaseResult(success = false, product = cancelledProduct, error = error)
      }
      val reset = initiated.copy(state = IapProductState.Valid)
      products[id] = reset
      val code = if (err is RevenueCatPurchaseException) err.code else "PURCHASE_FAILED"
      val error =
        IapError(
          code = code,
          message = err.message ?: code,
          productId = id,
          raw = err,
        )
      emitProductError(id, error)
      IapPurchaseResult(success = false, product = reset, error = error)
    }
  }

  override fun finish(product: IapProduct) {
    val existing = products[product.id] ?: product
    val finished = existing.copy(state = if (existing.owned) IapProductState.Owned else IapProductState.Finished)
    products[finished.id] = finished
    emit(IapEvent.Finished, finished)
    emitProductEvent(finished) { it.finished }
  }

  override suspend fun verify(
    product: IapProduct,
    verifyUrl: String,
    additionalData: Map<String, String>,
  ): IapVerificationResult {
    val verifier = config.verifier ?: return IapVerificationResult(valid = false)
    val payload =
      buildJsonObject {
        put("productId", product.id)
        put("alias", product.alias)
        put("platform", getPlatform().wire)
        val tx = product.transaction
        if (tx != null) {
          put(
            "transaction",
            buildJsonObject {
              put("id", tx.id)
              put("isSandbox", tx.isSandbox)
              tx.receipt?.let { put("receipt", it) }
              tx.purchaseToken?.let { put("purchaseToken", it) }
            },
          )
        }
        for ((k, v) in additionalData) {
          put(k, v)
        }
      }
    val response = verifier.verify(verifyUrl, payload)
    val body = response.body
    val bodyValid = body["valid"]?.jsonPrimitive?.booleanOrNull
    val isActive = body["isActive"]?.jsonPrimitive?.booleanOrNull
    val expTime = parseInstantOrNull(body["expirationTime"]?.jsonPrimitive?.contentOrNull)
    val plan = body["plan"]?.jsonPrimitive?.contentOrNull
    val isSandbox = body["isSandbox"]?.jsonPrimitive?.booleanOrNull ?: (product.transaction?.isSandbox == true)
    return IapVerificationResult(
      valid = response.ok && bodyValid != false,
      expirationTime = expTime,
      isActive = isActive,
      plan = plan,
      isSandbox = isSandbox,
      data = body,
    )
  }

  override suspend fun restore(): List<IapProduct> {
    val info = requirePlugin().restorePurchases()
    applyCustomerInfo(info)
    val owned = products.values.filter { it.owned }
    emit(IapEvent.Restored, owned)
    return owned
  }

  override suspend fun manageSubscriptions() {
    val handled = config.plugin?.showManageSubscriptions() == true
    if (handled) return
    val url = lastManagementUrl
    if (url != null) {
      config.openUrl?.invoke(url)
    }
  }

  override fun whenProduct(idOrAlias: String): IapProductEventSubscription {
    val bucket = bucketFor(resolveId(idOrAlias))
    return IapProductEventSubscription(
      updated = { handler -> bucket.updated.add(handler) },
      approved = { handler -> bucket.approved.add(handler) },
      finished = { handler -> bucket.finished.add(handler) },
      cancelled = { handler -> bucket.cancelled.add(handler) },
      error = { handler -> bucket.error.add(handler) },
    )
  }

  override fun on(
    event: IapEvent,
    handler: (Any?) -> Unit,
  ): () -> Unit {
    val list = eventListeners.getOrPut(event) { mutableListOf() }
    if (handler !in list) list.add(handler)
    return { list.remove(handler) }
  }

  override fun off(handler: (Any?) -> Unit) {
    eventListeners.values.forEach { it.remove(handler) }
  }

  override fun getPlatform(): IapPlatform = config.platform

  override fun isAvailable(): Boolean {
    val platform = getPlatform()
    return platform == IapPlatform.Ios || platform == IapPlatform.Android
  }

  override fun destroy() {
    val listenerId = customerListenerId
    customerListenerId = null
    if (listenerId != null) {
      runCatching { config.plugin?.removeCustomerInfoUpdateListener(listenerId) }
    }
    eventListeners.clear()
    productListeners.clear()
    initialized = false
  }
}

/** Creates a RevenueCat IAP provider with the given configuration. */
fun createRevenueCatIapProvider(config: RevenueCatIapConfig = RevenueCatIapConfig()): RevenueCatIapProvider = RevenueCatIapProvider(config)
