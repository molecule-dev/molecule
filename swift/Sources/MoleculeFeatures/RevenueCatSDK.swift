import Foundation

/// Some stores own the purchase flow and send customer changes (including
/// expiration without a store transaction). Keep those separate from delivery.
public protocol CustomerInfoStore: PurchaseStore {
  func observeCustomerInfo(_ receive: @escaping @Sendable (PurchaseAccount) async -> Void)
    async throws
  func showManageSubscriptions() async throws -> Bool
}

public struct RevenueCatCustomerInfo: Sendable {
  public struct Entitlement: Sendable {
    public let productIdentifier: String
    public let expirationDate, latestPurchaseDate: Date?
    public let isActive: Bool
    public init(
      productIdentifier: String, expirationDate: Date? = nil, latestPurchaseDate: Date? = nil,
      isActive: Bool = true
    ) {
      self.productIdentifier = productIdentifier
      self.expirationDate = expirationDate
      self.latestPurchaseDate = latestPurchaseDate
      self.isActive = isActive
    }
  }
  public var activeSubscriptions: Set<String>
  public var allPurchasedProductIdentifiers: Set<String>
  public var activeEntitlements: [Entitlement]
  public var managementURL: URL?
  public var transactions: [IAPTransaction]
  public init(
    activeSubscriptions: Set<String> = [], allPurchasedProductIdentifiers: Set<String> = [],
    activeEntitlements: [Entitlement] = [], managementURL: URL? = nil,
    transactions: [IAPTransaction] = []
  ) {
    self.activeSubscriptions = activeSubscriptions
    self.allPurchasedProductIdentifiers = allPurchasedProductIdentifiers
    self.activeEntitlements = activeEntitlements
    self.managementURL = managementURL
    self.transactions = transactions
  }
  /// Purchase history is authoritative for permanent unlocks only. SDK active
  /// status includes billing grace periods. Never create a receipt from a grant.
  public func account(previous: [String: IAPTransaction] = [:]) -> PurchaseAccount {
    var account = PurchaseAccount()
    account.activeSubscriptions = activeSubscriptions
    account.purchased = allPurchasedProductIdentifiers
    account.managementURL = managementURL
    var latest = previous
    for transaction in transactions where transaction.isValid && !transaction.id.isEmpty {
      let key = transaction.productId
      if let old = latest[key]?.purchaseTime, let date = transaction.purchaseTime, old > date {
        continue
      }
      latest[key] = transaction
    }
    for entitlement in activeEntitlements where entitlement.isActive {
      let key = entitlement.productIdentifier
      account.activeSubscriptions.insert(key)
      account.purchased.insert(key)
      guard let tx = latest[key], tx.productId == key, tx.isValid else { continue }
      latest[key] = IAPTransaction(
        id: tx.id, productId: key, receipt: tx.receipt, appStoreReceipt: tx.appStoreReceipt,
        purchaseToken: tx.purchaseToken,
        purchaseTime: entitlement.latestPurchaseDate ?? tx.purchaseTime,
        expirationTime: entitlement.expirationDate ?? tx.expirationTime, isValid: true)
    }
    for key in account.activeSubscriptions.union(account.purchased) {
      if let tx = latest[key], tx.productId == key, tx.isValid, !tx.id.isEmpty {
        account.transactions[key] = tx
      }
    }
    return account
  }
}

/// The app's native SDK binding supplies store products and verified purchases.
/// It may omit appUserID for SDK-managed anonymous identities. This adapter
/// never posts a second receipt for an SDK-managed purchase.
public protocol RevenueCatPurchases: Sendable {
  func configure(apiKey: String, appUserID: String?) async throws
  func products(identifiers: [String]) async throws -> [IAPListing]
  func customerInfo() async throws -> RevenueCatCustomerInfo
  func restorePurchases() async throws -> RevenueCatCustomerInfo
  func purchaseStoreProduct(_ product: IAPListing) async throws -> RevenueCatOrder
  func addCustomerInfoUpdateListener(
    _ listener: @escaping @Sendable (RevenueCatCustomerInfo) async -> Void
  ) async throws -> String
  func removeCustomerInfoUpdateListener(_ id: String) async
  /// Return false if the host should open the latest management URL instead.
  func showManageSubscriptions() async throws -> Bool
}
public enum RevenueCatOrder: Sendable {
  case pending
  case cancelled
  case purchased(IAPTransaction, RevenueCatCustomerInfo)
}
public struct RevenueCatPurchaseFailure: LocalizedError {
  public let code: String
  public let message: String
  public let userCancelled: Bool
  public init(code: String, message: String, userCancelled: Bool = false) {
    self.code = code
    self.message = message
    self.userCancelled = userCancelled
  }
  public var errorDescription: String? { message }
  public var cancelled: Bool {
    userCancelled || code == "1" || code == "PURCHASE_CANCELLED_ERROR"
      || message.localizedCaseInsensitiveContains("cancel")
  }
}

public actor RevenueCatSDKStore: CustomerInfoStore {
  public struct Configuration: Sendable {
    public var apiKey, iosApiKey, androidApiKey, appUserId: String?
    public init(
      apiKey: String? = nil, iosApiKey: String? = nil, androidApiKey: String? = nil,
      appUserId: String? = nil
    ) {
      self.apiKey = apiKey
      self.iosApiKey = iosApiKey
      self.androidApiKey = androidApiKey
      self.appUserId = appUserId
    }
    public func key(for platform: PurchasePlatform) throws -> String {
      let candidate: String?
      switch platform {
      case .ios, .macos: candidate = iosApiKey ?? apiKey
      case .android: candidate = androidApiKey ?? apiKey
      case .web, .unknown: candidate = apiKey ?? iosApiKey ?? androidApiKey
      }
      guard let candidate, !candidate.isEmpty, !candidate.lowercased().hasPrefix("sk_"),
        !candidate.contains(where: { $0.isWhitespace }),
        appUserId.map({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) ?? true
      else { throw IAPError("E_SETUP") }
      return candidate
    }
  }
  public nonisolated let platform: PurchasePlatform
  private let sdk: any RevenueCatPurchases
  private let configuration: Configuration
  private var epoch = UUID()
  private var initialized = false
  private var starting = false
  private var listener: String?
  private var listings: [String: IAPListing] = [:]
  private var delivered: Set<String> = []
  private var approvals: [String: IAPTransaction] = [:]
  private var last: PurchaseAccount?
  private var revision = UUID()
  private var purchaseResponse: PurchaseAccount?
  private var feed = AsyncStream<IAPTransaction>.makeStream()
  public init(
    platform: PurchasePlatform, configuration: Configuration, sdk: any RevenueCatPurchases
  ) {
    self.platform = platform
    self.configuration = configuration
    self.sdk = sdk
  }
  public func available() -> Bool {
    platform == .ios || platform == .macos || platform == .android
  }
  public func initialize() async throws {
    if initialized { return }
    guard !starting else { throw IAPError("E_SETUP") }
    starting = true
    defer { starting = false }
    let token = epoch
    try await sdk.configure(
      apiKey: configuration.key(for: platform), appUserID: configuration.appUserId)
    guard epoch == token else { throw CancellationError() }
    initialized = true
  }
  private func session() throws -> UUID {
    guard initialized else { throw IAPError("E_SETUP") }
    return epoch
  }
  private func accept(_ info: RevenueCatCustomerInfo) -> PurchaseAccount {
    revision = UUID()
    var account = info.account(previous: last?.transactions ?? [:])
    if account.managementURL == nil { account.managementURL = last?.managementURL }
    last = account
    purchaseResponse = nil
    return account
  }
  private func receive(
    _ info: RevenueCatCustomerInfo, token: UUID, send: @Sendable (PurchaseAccount) async -> Void
  ) async {
    guard epoch == token, initialized else { return }
    let account = accept(info)
    await send(account)
  }
  public func observeCustomerInfo(_ receive: @escaping @Sendable (PurchaseAccount) async -> Void)
    async throws
  {
    let token = try session()
    guard listener == nil else { throw IAPError("E_SETUP") }
    let id = try await sdk.addCustomerInfoUpdateListener { [weak self] info in
      await self?.receive(info, token: token, send: receive)
    }
    guard token == epoch else {
      await sdk.removeCustomerInfoUpdateListener(id)
      throw CancellationError()
    }
    listener = id
  }
  public func products(_ ids: [String]) async throws -> [IAPListing] {
    let token = try session()
    let requested = Set(ids)
    let values = ids.isEmpty ? [] : try await sdk.products(identifiers: ids)
    guard epoch == token else { throw CancellationError() }
    listings.removeAll()
    for listing in values where requested.contains(listing.id) { listings[listing.id] = listing }
    return ids.compactMap { listings[$0] }
  }
  public func account() async throws -> PurchaseAccount {
    let token = try session()
    if let purchaseResponse {
      self.purchaseResponse = nil
      return purchaseResponse
    }
    let current = revision
    let snapshot = try await sdk.customerInfo()
    guard epoch == token else { throw CancellationError() }
    // An expiration callback may arrive while the older request is in flight.
    if current != revision, let last { return last }
    return accept(snapshot)
  }
  public func restore() async throws -> PurchaseAccount {
    let token = try session()
    let snapshot = try await sdk.restorePurchases()
    guard epoch == token else { throw CancellationError() }
    return accept(snapshot)
  }
  public func purchase(_ id: String) async throws -> StoreOrder {
    let token = try session()
    guard available() else { throw IAPError("E_NOT_AVAILABLE") }
    guard let listing = listings[id] else { throw IAPError("PRODUCT_NOT_FOUND", productId: id) }
    let result: RevenueCatOrder
    do {
      result = try await sdk.purchaseStoreProduct(listing)
    } catch let error as RevenueCatPurchaseFailure {
      if error.cancelled { return .cancelled }
      throw IAPError(
        error.code.isEmpty ? "PURCHASE_FAILED" : error.code, productId: id, message: error.message)
    }
    guard epoch == token else { throw CancellationError() }
    switch result {
    case .pending: return .pending
    case .cancelled: return .cancelled
    case .purchased(let transaction, var info):
      guard transaction.productId == id, transaction.isValid, !transaction.id.isEmpty else {
        throw IAPError("E_VERIFICATION_FAILED", productId: id)
      }
      info.transactions.append(transaction)
      let account = accept(info)
      if listing.type != .consumable { purchaseResponse = account }
      approvals[transaction.id] = transaction
      return .approved(transaction)
    }
  }
  /// SDK-managed transactions are already finished on the store. Track
  /// application delivery separately for explicit consumable acknowledgments.
  public func finish(_ transaction: IAPTransaction) throws {
    _ = try session()
    guard transaction.isValid,
      approvals[transaction.id]?.productId == transaction.productId
        || last?.transactions[transaction.productId]?.id == transaction.id
        || delivered.contains(transaction.id)
    else { throw IAPError("E_NOT_OWNED", productId: transaction.productId) }
    delivered.insert(transaction.id)
    approvals[transaction.id] = nil
  }
  /// Customer ownership changes and store deliveries are distinct inputs. The
  /// host can submit deferred approvals here after SDK receipt verification.
  public func receiveDeferredPurchase(_ transaction: IAPTransaction, info: RevenueCatCustomerInfo)
    throws
  {
    _ = try session()
    guard !transaction.id.isEmpty, transaction.isValid, !transaction.productId.isEmpty else {
      throw IAPError("E_VERIFICATION_FAILED")
    }
    guard !delivered.contains(transaction.id), approvals[transaction.id] == nil else { return }
    var snapshot = info
    snapshot.transactions.append(transaction)
    let account = accept(snapshot)
    if listings[transaction.productId]?.type != .consumable { purchaseResponse = account }
    approvals[transaction.id] = transaction
    feed.continuation.yield(transaction)
  }
  public func updates() -> AsyncStream<IAPTransaction> { feed.stream }
  public func showManageSubscriptions() async throws -> Bool {
    _ = try session()
    return try await sdk.showManageSubscriptions()
  }
  public func destroy() async {
    epoch = UUID()
    initialized = false
    listings.removeAll()
    approvals.removeAll()
    delivered.removeAll()
    last = nil
    purchaseResponse = nil
    feed.continuation.finish()
    feed = AsyncStream.makeStream()
    let id = listener
    listener = nil
    if let id { await sdk.removeCustomerInfoUpdateListener(id) }
  }
}
