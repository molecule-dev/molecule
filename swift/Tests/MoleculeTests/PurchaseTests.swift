import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private let catalog: [IAPDefinition] = [
  .init(id: "pro_monthly", alias: "pro", type: .subscription, group: "storage"),
  .init(id: "unlock", alias: "lifetime", type: .nonConsumable),
  .init(id: "credits", alias: "tokens", type: .consumable),
]

/// This test storefront never reaches StoreKit, RevenueCat, or a payment network.
private actor TestStorefront: PurchaseStore {
  nonisolated let platform = PurchasePlatform.ios
  var initialized = 0
  var finished: [String] = []
  var destroyed = false
  private var snapshot = PurchaseAccount()
  private var orders: [StoreOrder]
  private let stream = AsyncStream<IAPTransaction>.makeStream()
  init(_ orders: [StoreOrder] = []) { self.orders = orders }
  func available() -> Bool { true }
  func initialize() { initialized += 1 }
  func products(_ ids: [String]) -> [IAPListing] {
    catalog.filter { ids.contains($0.id) }.map { entry in
      .init(
        id: entry.id, type: entry.type, title: entry.alias, description: "Storage", price: "$9.99",
        amount: 9.99, currency: "USD",
        subscriptionPeriod: entry.type == .subscription ? .init(iso: "P1M") : nil,
        introPrice: "$0.00", trialPeriodDays: 7)
    }
  }
  func account() -> PurchaseAccount { snapshot }
  func purchase(_ id: String) throws -> StoreOrder {
    guard !orders.isEmpty else { throw IAPError("E_SERVICE_ERROR", productId: id) }
    let order = orders.removeFirst()
    if case .approved(let tx) = order, tx.productId == id, tx.isValid {
      snapshot.transactions[id] = tx
      snapshot.purchased.insert(id)
      if id == "pro_monthly" { snapshot.activeSubscriptions.insert(id) }
    }
    return order
  }
  func finish(_ transaction: IAPTransaction) { finished.append(transaction.id) }
  func restore() -> PurchaseAccount { snapshot }
  func updates() -> AsyncStream<IAPTransaction> { stream.stream }
  func destroy() {
    destroyed = true
    stream.continuation.finish()
  }
}

private actor PurchaseServiceFixture: HTTPTransport {
  var requests: [URLRequest] = []
  private var subscribed = false
  private var expired = false
  func expire() { expired = true }
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    func response(_ json: String, _ code: Int = 200) -> HTTPResult {
      .init(status: code, data: Data(json.utf8))
    }
    guard let url = request.url else { throw URLError(.badURL) }
    switch (url.host, url.path, request.httpMethod) {
    case ("api.example.test", "/verify", "POST"):
      return response(
        #"{"valid":true,"isActive":true,"plan":"pro","expirationTime":"2027-01-11T12:00:00.000Z"}"#)
    case ("api.example.test", "/reject", "POST"): return response(#"{"valid":true}"#, 403)
    case ("api.revenuecat.com", "/v1/receipts", "POST"):
      subscribed = true
    case ("api.revenuecat.com", "/v1/subscribers/user_42", "GET"): break
    default: throw URLError(.unsupportedURL)
    }
    if expired {
      return response(
        #"{"subscriber":{"subscriptions":{"pro_monthly":{"expires_date":"2025-01-01T00:00:00Z"}},"non_subscriptions":{"unlock":[{"purchase_date":"2025-01-01T00:00:00Z"}],"pro_monthly":[{}]}}}"#
      )
    }
    if subscribed {
      return response(
        #"{"subscriber":{"management_url":"https://apps.apple.com/account/subscriptions","entitlements":{"pro":{"product_identifier":"pro_monthly","expires_date":"2027-01-11T12:00:00.000Z"}},"non_subscriptions":{"unlock":[{}]}}}"#
      )
    }
    return response(
      #"{"subscriber":{"subscriptions":{},"entitlements":{},"non_subscriptions":{}}}"#)
  }
}

final class PurchaseTests: XCTestCase {
  func testIAP() async throws {
    let tx = IAPTransaction(id: "credit-1", productId: "credits", receipt: "fixture", isValid: true)
    let store = TestStorefront([.cancelled, .pending, .approved(tx)])
    let client = PurchaseCenter(store: store, transport: PurchaseServiceFixture())
    let registry = BondRegistry()
    await registry.setProvider(PurchaseCenter.bond, client)
    let bonded = await registry.getProvider(PurchaseCenter.bond)
    let provider = try XCTUnwrap(bonded)
    let events = await provider.events(for: nil)
    let onlyCredits = await provider.events(for: "tokens")
    try await provider.register(catalog)
    let early = await provider.order("pro")
    XCTAssertEqual(early.error?.code, "E_NOT_AVAILABLE")
    try await provider.initialize()
    try await provider.initialize()
    let initialized = await store.initialized
    XCTAssertEqual(initialized, 1)
    do {
      try await provider.register([.init(id: "bad", alias: "pro", type: .subscription)])
      XCTFail("Alias collision")
    } catch { XCTAssertEqual((error as? IAPError)?.code, "E_SETUP") }
    try await provider.refresh()
    let all = await provider.getAll()
    XCTAssertEqual(all.map(\.id), catalog.map(\.id))
    XCTAssertEqual(all.first?.listing?.priceMicros, 9_990_000)
    XCTAssertEqual(all.first?.listing?.subscriptionPeriod, .monthly)
    XCTAssertEqual(all.first?.listing?.trialPeriodDays, 7)
    XCTAssertEqual(all.first?.definition.group, "storage")
    let cancelled = await provider.order("pro")
    XCTAssertFalse(cancelled.success)
    XCTAssertEqual(cancelled.product?.state, .cancelled)
    XCTAssertEqual(cancelled.error?.code, "CANCELLED")
    let pending = await provider.order("pro_monthly")
    XCTAssertEqual(pending.error?.code, "E_DEFERRED")
    XCTAssertEqual(pending.product?.state, .requested)
    let granted = await provider.order("tokens")
    XCTAssertTrue(granted.success)
    XCTAssertEqual(granted.transaction, tx)
    XCTAssertEqual(granted.product?.state, .approved)
    let before = await store.finished
    XCTAssertTrue(before.isEmpty)
    try await provider.finish("tokens")
    try await provider.finish("credits")
    let after = await store.finished
    XCTAssertEqual(after, [tx.id])
    let eligible = await provider.canPurchase("credits")
    XCTAssertTrue(eligible)
    let restored = try await provider.restore()
    XCTAssertTrue(restored.isEmpty)
    await provider.destroy()
    var kinds: [IAPEvent.Kind] = []
    for await event in events { kinds.append(event.kind) }
    XCTAssertEqual(
      kinds.filter { $0 != .updated },
      [.error, .ready, .cancelled, .pending, .approved, .finished, .restored])
    var creditKinds: [IAPEvent.Kind] = []
    for await event in onlyCredits {
      creditKinds.append(event.kind)
      XCTAssertEqual(event.product?.id, "credits")
    }
    XCTAssertEqual(creditKinds, [.updated, .updated, .approved, .finished])
    let destroyed = await store.destroyed
    XCTAssertTrue(destroyed)
  }

  @MainActor func testIAPRevenueCat() async throws {
    let transaction = IAPTransaction(
      id: "tx_1001", productId: "pro_monthly", receipt: "signed-fixture",
      purchaseTime: Date(timeIntervalSince1970: 1_765_000_000), isValid: true)
    let plugin = TestStorefront([.approved(transaction)])
    let http = PurchaseServiceFixture()
    let config = RevenueCatAdapter.Configuration(
      appUserId: "user_42", apiKey: "generic-fixture", iosApiKey: "ios-fixture",
      androidApiKey: "android-fixture")
    let adapter = RevenueCatAdapter(
      store: plugin, configuration: config, transport: http,
      now: { Date(timeIntervalSince1970: 1_765_000_000) })
    let client = PurchaseCenter(store: adapter, transport: http)
    let events = await client.events(for: "pro")
    try await client.initialize()
    try await client.register(catalog)
    try await client.refresh()
    let pro = await client.get("pro")
    XCTAssertEqual(pro?.listing?.price, "$9.99")
    XCTAssertEqual(pro?.owned, false)
    XCTAssertEqual(pro?.canPurchase, true)
    let order = await client.order("pro")
    XCTAssertTrue(order.success)
    XCTAssertEqual(order.product?.state, .owned)
    XCTAssertEqual(order.transaction?.id, "tx_1001")
    let duplicate = await client.order("pro")
    XCTAssertEqual(duplicate.error?.code, "E_ALREADY_OWNED")
    let verification = try await client.verify(
      "pro", url: try XCTUnwrap(URL(string: "https://api.example.test/verify")),
      additionalData: ["userId": "user_42", "productId": "override"])
    XCTAssertTrue(verification.valid)
    XCTAssertEqual(verification.isActive, true)
    XCTAssertEqual(verification.plan, "pro")
    XCTAssertEqual(
      verification.expirationTime, try Date.ISO8601FormatStyle().parse("2027-01-11T12:00:00Z"))
    let rejected = try await client.verify(
      "pro", url: try XCTUnwrap(URL(string: "https://api.example.test/reject")))
    XCTAssertFalse(rejected.valid)
    let owned = try await client.restore()
    XCTAssertEqual(owned.map(\.id), ["pro_monthly", "unlock"])
    var management: URL?
    try await client.manageSubscriptions { management = $0 }
    XCTAssertEqual(management?.absoluteString, "https://apps.apple.com/account/subscriptions")
    await http.expire()
    try await client.refresh()
    let expired = await client.get("pro")
    let kept = await client.get("unlock")
    XCTAssertEqual(expired?.state, .valid)
    XCTAssertEqual(expired?.owned, false)
    XCTAssertEqual(kept?.owned, true)
    let requests = await http.requests
    let receipts = requests.filter { $0.url?.path == "/v1/receipts" }
    XCTAssertEqual(receipts.count, 2)
    for (index, request) in receipts.enumerated() {
      XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer ios-fixture")
      XCTAssertEqual(request.value(forHTTPHeaderField: "X-Platform"), "ios")
      let body = try XCTUnwrap(
        try JSONSerialization.jsonObject(with: try XCTUnwrap(request.httpBody)) as? [String: Any])
      XCTAssertEqual(body["app_user_id"] as? String, "user_42")
      XCTAssertEqual(body["fetch_token"] as? String, "signed-fixture")
      XCTAssertEqual(body["is_restore"] as? Bool, index == 1)
    }
    let verificationRequest = try XCTUnwrap(requests.first { $0.url?.path == "/verify" })
    XCTAssertNil(verificationRequest.value(forHTTPHeaderField: "Authorization"))
    let body = try XCTUnwrap(
      try JSONSerialization.jsonObject(with: try XCTUnwrap(verificationRequest.httpBody))
        as? [String: Any])
    XCTAssertEqual(body["productId"] as? String, "pro_monthly")
    XCTAssertEqual(body["alias"] as? String, "pro")
    XCTAssertEqual(body["platform"] as? String, "ios")
    XCTAssertEqual(body["userId"] as? String, "user_42")
    XCTAssertEqual((body["transaction"] as? [String: Any])?["id"] as? String, "tx_1001")
    await client.destroy()
    var kinds: [IAPEvent.Kind] = []
    for await event in events { kinds.append(event.kind) }
    XCTAssertEqual(kinds.filter { $0 == .approved }.count, 1)
    XCTAssertEqual(kinds.filter { $0 == .expired }.count, 1)
    XCTAssertEqual(kinds.filter { $0 == .finished }.count, 1)
  }

  func testRejectUnverifiedTransaction() async throws {
    let store = TestStorefront([
      .approved(.init(id: "bad", productId: "pro_monthly", isValid: false))
    ])
    let client = PurchaseCenter(store: store, transport: PurchaseServiceFixture())
    try await client.register(catalog)
    try await client.initialize()
    try await client.refresh()
    let order = await client.order("pro")
    XCTAssertFalse(order.success)
    XCTAssertEqual(order.error?.code, "E_VERIFICATION_FAILED")
    let finished = await store.finished
    XCTAssertTrue(finished.isEmpty)
    await client.destroy()
  }

  #if canImport(StoreKit)
    func testStoreKitConfigurationWithoutPayment() async throws {
      let native = StoreKitPurchaseStore(accountToken: UUID())
      let client = PurchaseCenter(store: native, transport: PurchaseServiceFixture())
      try await client.register(catalog)
      let first = await client.get("pro")
      XCTAssertEqual(first?.state, .registered)
      XCTAssertEqual(first?.canPurchase, false)
      #if os(macOS)
        XCTAssertEqual(client.platform, .macos)
      #else
        XCTAssertEqual(client.platform, .ios)
      #endif
      await client.destroy()
    }
  #endif
}
