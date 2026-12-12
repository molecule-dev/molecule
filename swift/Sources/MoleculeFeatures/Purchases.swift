import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct IAPDefinition: Sendable, Equatable, Identifiable {
  public enum Kind: String, Sendable {
    case consumable, subscription
    case nonConsumable = "non-consumable"
  }
  public let id, alias: String
  public let type: Kind
  public let group: String?
  public init(id: String, alias: String, type: Kind, group: String? = nil) {
    self.id = id
    self.alias = alias
    self.type = type
    self.group = group
  }
}

public struct IAPListing: Sendable, Equatable, Identifiable {
  public enum Period: String, Sendable {
    case weekly, monthly, yearly, lifetime
    public init?(iso: String) {
      switch iso.uppercased().last {
      case "W": self = .weekly
      case "M": self = .monthly
      case "Y": self = .yearly
      default: return nil
      }
    }
  }
  public let id, title, description, price, currency: String
  public let priceMicros: Int64
  public let subscriptionPeriod: Period?
  public let introPrice: String?
  public let trialPeriodDays: Int?
  public let type: IAPDefinition.Kind
  public init(
    id: String, type: IAPDefinition.Kind, title: String, description: String, price: String,
    amount: Decimal, currency: String, subscriptionPeriod: Period? = nil, introPrice: String? = nil,
    trialPeriodDays: Int? = nil
  ) {
    self.id = id
    self.type = type
    self.title = title
    self.description = description
    self.price = price
    self.currency = currency
    var micros = amount * 1_000_000
    var rounded = Decimal()
    NSDecimalRound(&rounded, &micros, 0, .plain)
    priceMicros = NSDecimalNumber(decimal: rounded).int64Value
    self.subscriptionPeriod = subscriptionPeriod
    self.introPrice = introPrice
    self.trialPeriodDays = trialPeriodDays
  }
}
/// A signed store receipt is sensitive. Never persist it in logs or analytics.
public struct IAPTransaction: Sendable, Equatable, Codable, Identifiable {
  public let id, productId: String
  public let receipt, appStoreReceipt, purchaseToken: String?
  public let purchaseTime, expirationTime: Date?
  public let isValid: Bool
  public init(
    id: String, productId: String, receipt: String? = nil, appStoreReceipt: String? = nil,
    purchaseToken: String? = nil, purchaseTime: Date? = nil, expirationTime: Date? = nil,
    isValid: Bool
  ) {
    self.id = id
    self.productId = productId
    self.receipt = receipt
    self.appStoreReceipt = appStoreReceipt
    self.purchaseToken = purchaseToken
    self.purchaseTime = purchaseTime
    self.expirationTime = expirationTime
    self.isValid = isValid
  }
}
public struct IAPProduct: Sendable, Equatable, Identifiable {
  public enum State: String, Sendable {
    case registered, valid, invalid, requested, initiated, approved, finished, owned, cancelled,
      downloading
  }
  public let definition: IAPDefinition
  public var id: String { definition.id }
  public var alias: String { definition.alias }
  public fileprivate(set) var listing: IAPListing?
  public fileprivate(set) var state: State = .registered
  public fileprivate(set) var transaction: IAPTransaction?
  public fileprivate(set) var owned = false
  public var canPurchase: Bool {
    listing != nil && !owned && [.valid, .cancelled, .finished].contains(state)
  }
}
public struct IAPError: LocalizedError, Equatable {
  public let code: String
  public let productId: String?
  public let message: String
  public var errorDescription: String? { message }
  public init(_ code: String, productId: String? = nil, message: String? = nil) {
    self.code = code
    self.productId = productId
    let fallback = [
      "E_UNKNOWN": "An unknown error occurred.", "E_SETUP": "Failed to set up in-app purchases.",
      "E_NOT_AVAILABLE": "In-app purchases are not available.",
      "E_USER_CANCELLED": "Purchase was cancelled.",
      "E_ITEM_UNAVAILABLE": "This item is not available for purchase.",
      "E_NETWORK": "Network error.", "E_SERVICE_ERROR": "The store service encountered an error.",
      "E_ALREADY_OWNED": "You already own this item.", "E_NOT_OWNED": "You do not own this item.",
      "E_VERIFICATION_FAILED": "Purchase verification failed.",
      "E_DEFERRED": "Purchase requires approval.",
    ]
    let key = code == "CANCELLED" ? "E_USER_CANCELLED" : code
    self.message = t(
      "iap.error." + key,
      defaultValue: fallback[key] ?? message
        ?? t("iap.error.E_UNKNOWN", defaultValue: "An unknown error occurred."))
  }
}
public struct IAPResult: Sendable {
  public let product: IAPProduct?
  public let error: IAPError?
  public var transaction: IAPTransaction? { success ? product?.transaction : nil }
  public var success: Bool { error == nil && product?.transaction?.isValid == true }
}
public struct IAPVerification: Sendable {
  public let valid: Bool
  public let isActive: Bool?
  public let expirationTime: Date?
  public let plan: String?
  public let data: Data
}
public struct IAPEvent: Sendable {
  public enum Kind: String, Sendable {
    case ready, approved, finished, cancelled, error, pending, expired, restored
    case updated = "product-updated"
  }
  public let kind: Kind
  public let product: IAPProduct?
  public let error: IAPError?
  public let restored: [IAPProduct]
}

public enum PurchasePlatform: String, Sendable { case ios, macos, android, web, unknown }
public struct PurchaseAccount: Sendable {
  public var activeSubscriptions: Set<String> = []
  public var purchased: Set<String> = []
  public var transactions: [String: IAPTransaction] = [:]
  public var managementURL: URL?
  public init() {}
}
public enum StoreOrder: Sendable {
  case cancelled, pending
  case approved(IAPTransaction)
}
public protocol PurchaseStore: Sendable {
  var platform: PurchasePlatform { get }
  func available() async -> Bool
  func initialize() async throws
  func products(_ ids: [String]) async throws -> [IAPListing]
  func account() async throws -> PurchaseAccount
  func purchase(_ id: String) async throws -> StoreOrder
  func finish(_ transaction: IAPTransaction) async throws
  func restore() async throws -> PurchaseAccount
  func updates() async -> AsyncStream<IAPTransaction>
  func destroy() async
}
public protocol IAPProvider: Sendable {
  var platform: PurchasePlatform { get }
  func isAvailable() async -> Bool
  func initialize() async throws
  func register(_ definitions: [IAPDefinition]) async throws
  func refresh() async throws
  func get(_ key: String) async -> IAPProduct?
  func getAll() async -> [IAPProduct]
  func canPurchase(_ key: String) async -> Bool
  func order(_ key: String) async -> IAPResult
  func finish(_ key: String) async throws
  func verify(_ key: String, url: URL, additionalData: [String: String]) async throws
    -> IAPVerification
  func restore() async throws -> [IAPProduct]
  func manageSubscriptions(open: @MainActor @Sendable (URL) -> Void) async throws
  func events(for key: String?) async -> AsyncStream<IAPEvent>
  func destroy() async
}

private func purchaseDate(_ raw: String?) throws -> Date? {
  guard let raw else { return nil }
  if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw) {
    return date
  }
  return try Date.ISO8601FormatStyle().parse(raw)
}

/// The native default is StoreKit 2. A platform without a store can still
/// register a catalog, but cannot take payment or synthesize an entitlement.
public actor PurchaseCenter: IAPProvider {
  public static let bond = Bond<any IAPProvider>("iap")
  private let store: (any PurchaseStore)?
  private let transport: any HTTPTransport
  public nonisolated let platform: PurchasePlatform
  private var ids: [String] = []
  private var products: [String: IAPProduct] = [:]
  private var aliases: [String: String] = [:]
  private var managementURL: URL?
  private var listeners: [UUID: (String?, AsyncStream<IAPEvent>.Continuation)] = [:]
  private var observer: Task<Void, Never>?
  private var started = false
  private var generation = UUID()
  private var pending: [String: [IAPTransaction]] = [:]
  private var processing: Set<String> = []
  private var completed: Set<String> = []
  private var starting = false
  public init(store: any PurchaseStore, transport: any HTTPTransport = HTTPClient()) {
    self.store = store
    self.transport = transport
    self.platform = store.platform
  }
  public init() {
    #if canImport(StoreKit)
      let native = StoreKitPurchaseStore()
      store = native
      platform = native.platform
    #else
      store = nil
      platform = .unknown
    #endif
    transport = HTTPClient()
  }
  deinit { observer?.cancel() }
  public func isAvailable() async -> Bool { await store?.available() ?? false }
  public func events(for key: String? = nil) -> AsyncStream<IAPEvent> {
    let id = UUID()
    let (stream, continuation) = AsyncStream<IAPEvent>.makeStream()
    listeners[id] = (key, continuation)
    continuation.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    return stream
  }
  private func remove(_ id: UUID) { listeners[id] = nil }
  private func emit(
    _ kind: IAPEvent.Kind, _ product: IAPProduct? = nil, error: IAPError? = nil,
    restored: [IAPProduct] = []
  ) {
    let event = IAPEvent(kind: kind, product: product, error: error, restored: restored)
    for (key, listener) in listeners.values {
      if let key, key != product?.id, key != product?.alias, key != error?.productId { continue }
      listener.yield(event)
    }
  }
  public func initialize() async throws {
    if started { return }
    guard let store, !starting else { throw IAPError("E_NOT_AVAILABLE") }
    starting = true
    defer { starting = false }
    let epoch = generation
    try await store.initialize()
    guard generation == epoch else { throw CancellationError() }
    if let source = store as? any CustomerInfoStore {
      try await source.observeCustomerInfo { [weak self] account in
        await self?.receiveAccount(account, epoch: epoch)
      }
    }
    let stream = await store.updates()
    guard generation == epoch else { throw CancellationError() }
    started = true
    emit(.ready)
    observer = Task { [weak self] in
      for await transaction in stream {
        guard !Task.isCancelled else { return }
        await self?.receive(transaction, epoch: epoch)
      }
    }
  }
  public func register(_ definitions: [IAPDefinition]) throws {
    var lookup = aliases
    for entry in definitions {
      guard !entry.id.isEmpty, !entry.alias.isEmpty,
        products[entry.id].map({ $0.definition == entry }) ?? true
      else { throw IAPError("E_SETUP", productId: entry.id) }
      for key in [entry.id, entry.alias] {
        if let prior = lookup[key], prior != entry.id {
          throw IAPError("E_SETUP", productId: entry.id)
        }
        lookup[key] = entry.id
      }
    }
    aliases = lookup
    for entry in definitions where products[entry.id] == nil {
      ids.append(entry.id)
      products[entry.id] = IAPProduct(definition: entry)
    }
  }
  public func get(_ key: String) -> IAPProduct? { products[aliases[key] ?? key] }
  public func getAll() -> [IAPProduct] { ids.compactMap { products[$0] } }
  public func canPurchase(_ key: String) -> Bool { get(key)?.canPurchase ?? false }
  private func receiveAccount(_ account: PurchaseAccount, epoch: UUID) {
    guard generation == epoch else { return }
    apply(account)
  }
  private func apply(_ account: PurchaseAccount) {
    managementURL = account.managementURL
    for id in ids {
      guard var product = products[id] else { continue }
      let before = product
      switch product.definition.type {
      case .consumable: continue
      case .subscription: product.owned = account.activeSubscriptions.contains(id)
      case .nonConsumable: product.owned = account.purchased.contains(id)
      }
      if let tx = account.transactions[id], tx.isValid, tx.productId == id, product.owned {
        product.transaction = tx
      }
      if product.owned {
        product.state = .owned
      } else if before.owned {
        product.state = product.listing == nil ? .registered : .valid
      }
      products[id] = product
      if before.owned && !product.owned { emit(.expired, product) }
      if before != product { emit(.updated, product) }
    }
  }
  public func refresh() async throws {
    guard let store, started else { throw IAPError("E_NOT_AVAILABLE") }
    let epoch = generation
    let requested = ids
    let listings = try await store.products(requested)
    let info = try await store.account()
    guard epoch == generation else { throw CancellationError() }
    for id in requested {
      guard var product = products[id] else { continue }
      product.listing = listings.first { $0.id == id && $0.type == product.definition.type }
      if !product.owned && ![.initiated, .requested, .approved].contains(product.state) {
        product.state = product.listing == nil ? .invalid : .valid
      }
      products[id] = product
      emit(.updated, product)
    }
    apply(info)
    for tx in pending.values.flatMap({ $0 }) where products[tx.productId] != nil {
      await receive(tx, epoch: epoch)
    }
  }
  private func receive(_ tx: IAPTransaction, epoch: UUID) async {
    guard generation == epoch, let store else { return }
    guard let product = products[tx.productId], product.listing != nil else {
      if pending[tx.productId]?.contains(tx) != true {
        pending[tx.productId, default: []].append(tx)
      }
      return
    }
    if product.state == .initiated || processing.contains(tx.id) { return }
    if tx.isValid && !completed.contains(tx.id) {
      do { _ = try await approve(tx, epoch: epoch) } catch {
        emit(
          .error, product,
          error: error as? IAPError ?? IAPError("E_SERVICE_ERROR", productId: tx.productId))
      }
    } else {
      do {
        let info = try await store.account()
        if generation == epoch { apply(info) }
      } catch { emit(.error, product, error: IAPError("E_SERVICE_ERROR", productId: tx.productId)) }
    }
  }
  private func approve(_ tx: IAPTransaction, epoch: UUID) async throws -> IAPProduct {
    guard generation == epoch, let store, var item = products[tx.productId], tx.isValid,
      !tx.id.isEmpty
    else { throw IAPError("E_VERIFICATION_FAILED", productId: tx.productId) }
    guard processing.insert(tx.id).inserted else {
      throw IAPError("E_DEFERRED", productId: tx.productId)
    }
    defer { processing.remove(tx.id) }
    pending[tx.productId]?.removeAll { $0.id == tx.id }
    if completed.contains(tx.id) { return item }
    item.transaction = tx
    item.state = .approved
    products[item.id] = item
    emit(.approved, item)
    // Consumables must be delivered durably by the host before explicit finish.
    if item.definition.type == .consumable { return item }
    let info = try await store.account()
    guard generation == epoch else { throw CancellationError() }
    apply(info)
    guard products[item.id]?.owned == true else {
      throw IAPError("E_VERIFICATION_FAILED", productId: item.id)
    }
    try await complete(tx, epoch: epoch)
    return products[item.id] ?? item
  }
  private func complete(_ tx: IAPTransaction, epoch: UUID) async throws {
    guard let store, !completed.contains(tx.id) else { return }
    try await store.finish(tx)
    guard epoch == generation, var product = products[tx.productId] else {
      throw CancellationError()
    }
    completed.insert(tx.id)
    product.state = product.owned ? .owned : .finished
    products[tx.productId] = product
    emit(.finished, product)
  }
  public func finish(_ key: String) async throws {
    guard let item = get(key), let tx = item.transaction, tx.isValid,
      item.owned || item.definition.type == .consumable
    else { throw IAPError("E_NOT_OWNED", productId: key) }
    guard processing.insert(tx.id).inserted else {
      throw IAPError("E_DEFERRED", productId: item.id)
    }
    defer { processing.remove(tx.id) }
    try await complete(tx, epoch: generation)
  }
  private func failure(_ key: String, _ code: String, _ error: IAPError? = nil) -> IAPResult {
    let product = get(key)
    let reason = error ?? IAPError(code, productId: product?.id ?? key)
    let kind: IAPEvent.Kind =
      reason.code == "CANCELLED" ? .cancelled : reason.code == "E_DEFERRED" ? .pending : .error
    emit(kind, product, error: reason)
    return .init(product: product, error: reason)
  }
  public func order(_ key: String) async -> IAPResult {
    guard let store, started, await store.available() else {
      return failure(key, "E_NOT_AVAILABLE")
    }
    guard var item = get(key), item.listing != nil else { return failure(key, "PRODUCT_NOT_FOUND") }
    guard item.canPurchase else {
      return failure(key, item.owned ? "E_ALREADY_OWNED" : "E_DEFERRED")
    }
    let epoch = generation
    item.state = .initiated
    products[item.id] = item
    emit(.updated, item)
    do {
      let decision = try await store.purchase(item.id)
      guard generation == epoch else { throw CancellationError() }
      switch decision {
      case .pending:
        products[item.id]?.state = .requested
        return failure(key, "E_DEFERRED")
      case .cancelled:
        products[item.id]?.state = .cancelled
        return failure(key, "CANCELLED")
      case .approved(let tx):
        guard tx.productId == item.id else {
          throw IAPError("E_VERIFICATION_FAILED", productId: item.id)
        }
        return .init(product: try await approve(tx, epoch: epoch), error: nil)
      }
    } catch {
      if generation == epoch, products[item.id]?.owned == false {
        products[item.id]?.state = .valid
      }
      return failure(key, "E_SERVICE_ERROR", error as? IAPError)
    }
  }
  public func restore() async throws -> [IAPProduct] {
    guard started, let store else { throw IAPError("E_NOT_AVAILABLE") }
    let epoch = generation
    let info = try await store.restore()
    guard generation == epoch else { throw CancellationError() }
    apply(info)
    let owned = getAll().filter(\.owned)
    emit(.restored, restored: owned)
    return owned
  }
  public func manageSubscriptions(open: @MainActor @Sendable (URL) -> Void) async throws {
    if let source = store as? any CustomerInfoStore, try await source.showManageSubscriptions() {
      return
    }
    guard let url = managementURL, url.scheme?.lowercased() == "https", url.host != nil,
      url.user == nil, url.password == nil
    else { throw IAPError("E_NOT_AVAILABLE") }
    await open(url)
  }
  public func verify(_ key: String, url: URL, additionalData: [String: String] = [:]) async throws
    -> IAPVerification
  {
    guard let item = get(key), let transaction = item.transaction, transaction.isValid,
      url.scheme?.lowercased() == "https", url.host != nil, url.user == nil, url.password == nil
    else { throw IAPError("E_VERIFICATION_FAILED", productId: key) }
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    var body: [String: Any] = additionalData
    body["productId"] = item.id
    body["alias"] = item.alias
    body["platform"] = platform.rawValue
    body["transaction"] = try JSONSerialization.jsonObject(with: encoder.encode(transaction))
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let response = try await transport.send(request)
    struct Result: Decodable {
      let valid, isActive: Bool?
      let expirationTime, plan: String?
    }
    let result = try JSONDecoder().decode(Result.self, from: response.data)
    return .init(
      valid: (200...299).contains(response.status) && result.valid == true,
      isActive: result.isActive, expirationTime: try purchaseDate(result.expirationTime),
      plan: result.plan, data: response.data)
  }
  public func destroy() async {
    generation = UUID()
    started = false
    observer?.cancel()
    observer = nil
    for (_, listener) in listeners.values { listener.finish() }
    listeners.removeAll()
    products.removeAll()
    ids.removeAll()
    aliases.removeAll()
    managementURL = nil
    pending.removeAll()
    completed.removeAll()
    processing.removeAll()
    await store?.destroy()
  }
}

/// RevenueCat REST v1 adapter for a native storefront. Provide the public SDK
/// key and the stable app user ID used by the backend, never a secret API key.
public actor RevenueCatAdapter: PurchaseStore {
  public struct Configuration: Sendable {
    public var apiKey, iosApiKey, androidApiKey: String?
    public let appUserId: String
    public init(
      appUserId: String, apiKey: String? = nil, iosApiKey: String? = nil,
      androidApiKey: String? = nil
    ) {
      self.appUserId = appUserId
      self.apiKey = apiKey
      self.iosApiKey = iosApiKey
      self.androidApiKey = androidApiKey
    }
  }
  private struct Customer: Decodable {
    struct Grant: Decodable {
      enum CodingKeys: String, CodingKey {
        case productIdentifier = "product_identifier"
        case expiresDate = "expires_date"
        case gracePeriodExpiresDate = "grace_period_expires_date"
        case purchaseDateString = "purchase_date"
        case refundedAt = "refunded_at"
      }
      let productIdentifier, expiresDate, gracePeriodExpiresDate, purchaseDateString,
        refundedAt: String?
      func active(_ now: Date) throws -> Bool {
        guard refundedAt == nil else { return false }
        guard let end = try purchaseDate(expiresDate) else { return true }
        let grace = try purchaseDate(gracePeriodExpiresDate)
        return max(end, grace ?? end) > now
      }
    }
    struct Subscriber: Decodable {
      enum CodingKeys: String, CodingKey {
        case subscriptions, entitlements
        case managementURL = "management_url"
        case nonSubscriptions = "non_subscriptions"
      }
      let managementURL: URL?
      let subscriptions, entitlements: [String: Grant]?
      let nonSubscriptions: [String: [Grant]]?
    }
    let subscriber: Subscriber
  }
  private let store: any PurchaseStore
  private let configuration: Configuration
  private let transport: any HTTPTransport
  private let now: @Sendable () -> Date
  public nonisolated let platform: PurchasePlatform
  private var sdkKey: String?
  private var latest: [String: IAPTransaction] = [:]
  private var unsent: [String: IAPTransaction] = [:]
  public init(
    store: any PurchaseStore, configuration: Configuration,
    transport: any HTTPTransport = HTTPClient(), now: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.store = store
    self.platform = store.platform
    self.configuration = configuration
    self.transport = transport
    self.now = now
  }
  public func available() async -> Bool { await store.available() }
  public func initialize() async throws {
    if sdkKey != nil { return }
    let key: String?
    switch platform {
    case .ios, .macos: key = configuration.iosApiKey ?? configuration.apiKey
    case .android: key = configuration.androidApiKey ?? configuration.apiKey
    default: throw IAPError("E_NOT_AVAILABLE")
    }
    let user = configuration.appUserId
    guard let key, !key.isEmpty, !key.hasPrefix("sk_"), !key.contains(where: { $0.isWhitespace }),
      !user.isEmpty, user != ".", user != "..", !user.contains("/"), user.utf8.count <= 100
    else { throw IAPError("E_SETUP") }
    try await store.initialize()
    sdkKey = key
  }
  private func request(_ tx: IAPTransaction? = nil, restoring: Bool = false) async throws
    -> Customer
  {
    guard let sdkKey, let origin = URL(string: "https://api.revenuecat.com/v1") else {
      throw IAPError("E_SETUP")
    }
    let endpoint =
      tx == nil
      ? origin.appendingPathComponent("subscribers").appendingPathComponent(configuration.appUserId)
      : origin.appendingPathComponent("receipts")
    var request = URLRequest(url: endpoint)
    request.setValue("Bearer " + sdkKey, forHTTPHeaderField: "Authorization")
    request.setValue(platform == .android ? "android" : "ios", forHTTPHeaderField: "X-Platform")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let tx {
      guard tx.isValid, let token = tx.appStoreReceipt ?? tx.receipt ?? tx.purchaseToken,
        !token.isEmpty
      else { throw IAPError("E_VERIFICATION_FAILED", productId: tx.productId) }
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: [
        "app_user_id": configuration.appUserId, "fetch_token": token, "product_id": tx.productId,
        "is_restore": restoring,
      ])
    }
    let response = try await transport.send(request)
    guard (200...299).contains(response.status) else {
      throw IAPError("E_SERVICE_ERROR", productId: tx?.productId)
    }
    return try JSONDecoder().decode(Customer.self, from: response.data)
  }
  private func sync(_ tx: IAPTransaction, restoring: Bool) async throws {
    guard tx.isValid else {
      latest[tx.productId] = nil
      unsent[tx.id] = nil
      return
    }
    unsent[tx.id] = tx
    _ = try await request(tx, restoring: restoring)
    latest[tx.productId] = tx
    unsent[tx.id] = nil
  }
  public func products(_ ids: [String]) async throws -> [IAPListing] {
    try await store.products(ids)
  }
  public func account() async throws -> PurchaseAccount {
    for tx in Array(unsent.values) { try await sync(tx, restoring: false) }
    let subscriber = try await request().subscriber
    var result = PurchaseAccount()
    result.managementURL = subscriber.managementURL
    let timestamp = now()
    for (id, grant) in subscriber.subscriptions ?? [:] where try grant.active(timestamp) {
      result.activeSubscriptions.insert(id)
    }
    for (id, grants) in subscriber.nonSubscriptions ?? [:]
    where grants.contains(where: { $0.refundedAt == nil }) { result.purchased.insert(id) }
    for grant in subscriber.entitlements?.values ?? [:].values where try grant.active(timestamp) {
      guard let id = grant.productIdentifier else { continue }
      result.activeSubscriptions.insert(id)
      result.purchased.insert(id)
    }
    for id in result.activeSubscriptions.union(result.purchased) {
      if let tx = latest[id] { result.transactions[id] = tx }
    }
    return result
  }
  public func purchase(_ id: String) async throws -> StoreOrder {
    guard sdkKey != nil else { throw IAPError("E_SETUP") }
    let decision = try await store.purchase(id)
    if case .approved(let tx) = decision {
      guard tx.productId == id, tx.isValid else {
        throw IAPError("E_VERIFICATION_FAILED", productId: id)
      }
      try await sync(tx, restoring: false)
    }
    return decision
  }
  public func finish(_ transaction: IAPTransaction) async throws {
    try await store.finish(transaction)
  }
  public func restore() async throws -> PurchaseAccount {
    let restored = try await store.restore()
    for tx in restored.transactions.values where tx.isValid { try await sync(tx, restoring: true) }
    return try await account()
  }
  public func updates() async -> AsyncStream<IAPTransaction> {
    let source = await store.updates()
    return AsyncStream { output in
      let listener = Task { [weak self] in
        for await tx in source {
          guard let self, !Task.isCancelled else { break }
          do {
            try await self.sync(tx, restoring: false)
            output.yield(tx)
          } catch { continue }
        }
        output.finish()
      }
      output.onTermination = { _ in listener.cancel() }
    }
  }
  public func destroy() async {
    sdkKey = nil
    latest.removeAll()
    unsent.removeAll()
    await store.destroy()
  }
}

#if canImport(StoreKit)
  import StoreKit

  /// StoreKit 2 verifies signed transactions before anything can become owned.
  /// Ask to Buy and renewals arrive through Transaction.updates. Unfinished
  /// transactions replay on startup until fulfillment is acknowledged.
  public actor StoreKitPurchaseStore: PurchaseStore {
    #if os(macOS)
      public nonisolated let platform = PurchasePlatform.macos
    #else
      public nonisolated let platform = PurchasePlatform.ios
    #endif
    private let accountToken: UUID?
    private var listings: [String: StoreKit.Product] = [:]
    private var transactions: [String: StoreKit.Transaction] = [:]
    public init(accountToken: UUID? = nil) { self.accountToken = accountToken }
    public func available() async -> Bool { AppStore.canMakePayments }
    public func initialize() async throws {
      guard await available() else { throw IAPError("E_NOT_AVAILABLE") }
    }
    private static func period(_ value: StoreKit.Product.SubscriptionPeriod) -> IAPListing.Period? {
      switch value.unit {
      case .day: return value.value == 7 ? .weekly : nil
      case .week: return .weekly
      case .month: return .monthly
      case .year: return .yearly
      @unknown default: return nil
      }
    }
    private static func trialDays(_ offer: StoreKit.Product.SubscriptionOffer?) -> Int? {
      guard let offer, offer.paymentMode == .freeTrial else { return nil }
      let units = offer.period.value * offer.periodCount
      switch offer.period.unit {
      case .day: return units
      case .week: return 7 * units
      case .month: return 30 * units
      case .year: return 365 * units
      @unknown default: return nil
      }
    }
    public func products(_ ids: [String]) async throws -> [IAPListing] {
      let list = try await StoreKit.Product.products(for: ids)
      listings = [:]
      var result: [IAPListing] = []
      for item in list {
        let type: IAPDefinition.Kind
        switch item.type {
        case .autoRenewable, .nonRenewable: type = .subscription
        case .nonConsumable: type = .nonConsumable
        case .consumable: type = .consumable
        default: continue
        }
        listings[item.id] = item
        let intro = item.subscription?.introductoryOffer
        let period = item.subscription.flatMap { Self.period($0.subscriptionPeriod) }
        result.append(
          .init(
            id: item.id, type: type, title: item.displayName, description: item.description,
            price: item.displayPrice, amount: item.price,
            currency: item.priceFormatStyle.currencyCode, subscriptionPeriod: period,
            introPrice: intro?.displayPrice, trialPeriodDays: Self.trialDays(intro)))
      }
      return result
    }
    private func decode(_ value: StoreKit.VerificationResult<StoreKit.Transaction>) throws
      -> IAPTransaction
    {
      guard case .verified(let transaction) = value else { throw IAPError("E_VERIFICATION_FAILED") }
      let id = String(transaction.id)
      let valid =
        transaction.revocationDate == nil && !transaction.isUpgraded
        && (transaction.expirationDate ?? .distantFuture) > Date()
      transactions[id] = transaction
      return .init(
        id: id, productId: transaction.productID, receipt: value.jwsRepresentation,
        purchaseTime: transaction.purchaseDate, expirationTime: transaction.expirationDate,
        isValid: valid)
    }
    public func account() async throws -> PurchaseAccount {
      var info = PurchaseAccount()
      info.managementURL = URL(string: "https://apps.apple.com/account/subscriptions")
      for await value in StoreKit.Transaction.currentEntitlements {
        let tx = try decode(value)
        guard tx.isValid, let transaction = transactions[tx.id] else { continue }
        switch transaction.productType {
        case .autoRenewable: info.activeSubscriptions.insert(tx.productId)
        case .nonConsumable: info.purchased.insert(tx.productId)
        case .nonRenewable:
          guard tx.expirationTime != nil else { continue }
          info.activeSubscriptions.insert(tx.productId)
        default: continue
        }
        info.transactions[tx.productId] = tx
      }
      return info
    }
    public func purchase(_ id: String) async throws -> StoreOrder {
      guard let product = listings[id] else { throw IAPError("E_ITEM_UNAVAILABLE", productId: id) }
      var options = Set<StoreKit.Product.PurchaseOption>()
      if let accountToken { options.insert(.appAccountToken(accountToken)) }
      switch try await product.purchase(options: options) {
      case .success(let value): return .approved(try decode(value))
      case .userCancelled: return .cancelled
      case .pending: return .pending
      @unknown default: throw IAPError("E_SERVICE_ERROR", productId: id)
      }
    }
    public func finish(_ transaction: IAPTransaction) async throws {
      guard let native = transactions[transaction.id], native.productID == transaction.productId
      else { throw IAPError("E_NOT_OWNED", productId: transaction.productId) }
      await native.finish()
      transactions[transaction.id] = nil
    }
    public func restore() async throws -> PurchaseAccount {
      try await AppStore.sync()
      return try await account()
    }
    public func updates() async -> AsyncStream<IAPTransaction> {
      AsyncStream { output in
        let live = Task { [weak self] in
          for await value in StoreKit.Transaction.updates {
            guard let self, !Task.isCancelled else { break }
            if let transaction = try? await self.decode(value) { output.yield(transaction) }
          }
        }
        let replay = Task { [weak self] in
          for await value in StoreKit.Transaction.unfinished {
            guard let self, !Task.isCancelled else { break }
            if let transaction = try? await self.decode(value) { output.yield(transaction) }
          }
        }
        output.onTermination = { _ in
          live.cancel()
          replay.cancel()
        }
      }
    }
    public func destroy() {
      listings.removeAll()
      transactions.removeAll()
    }
  }
#endif
