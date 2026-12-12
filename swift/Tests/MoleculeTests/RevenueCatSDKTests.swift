import Foundation
import MoleculeAuth
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Exercises the SDK boundary without configuring a vendor or charging a user.
private actor SDKFixture: RevenueCatPurchases {
  typealias Listener = @Sendable (RevenueCatCustomerInfo) async -> Void
  var configured: [String] = []
  var userID: String?
  var received: [String] = []
  var removed: [String] = []
  var nativeManagement: Bool = false
  var lastListener: Listener?
  var response: RevenueCatOrder = .cancelled
  var failure: RevenueCatPurchaseFailure?
  var current = RevenueCatCustomerInfo()
  func configure(apiKey: String, appUserID: String?) {
    configured.append(apiKey)
    userID = appUserID
  }
  func products(identifiers: [String]) -> [IAPListing] {
    identifiers.map { id in
      IAPListing(
        id: id, type: id == "unlock" ? .nonConsumable : .subscription, title: id,
        description: "Plan", price: "$9.99", amount: 9.99, currency: "USD",
        subscriptionPeriod: id == "unlock" ? nil : .init(iso: "P1M"), introPrice: "$0.00")
    }
  }
  func customerInfo() -> RevenueCatCustomerInfo { current }
  func restorePurchases() -> RevenueCatCustomerInfo { current }
  func purchaseStoreProduct(_ product: IAPListing) throws -> RevenueCatOrder {
    received.append(product.id)
    if let failure { throw failure }
    return response
  }
  func addCustomerInfoUpdateListener(_ listener: @escaping Listener) -> String {
    lastListener = listener
    return "listener-\(configured.count)"
  }
  func removeCustomerInfoUpdateListener(_ id: String) { removed.append(id) }
  func showManageSubscriptions() -> Bool { nativeManagement }
  func enableManagement() { nativeManagement = true }
  func emit(_ info: RevenueCatCustomerInfo) async {
    current = info
    await lastListener?(info)
  }
  func order(_ value: RevenueCatOrder) {
    failure = nil
    response = value
  }
  func reject(_ reason: RevenueCatPurchaseFailure) { failure = reason }
}
private actor SDKVerifier: HTTPTransport {
  var requests: [URLRequest] = []
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    return HTTPResult(
      status: 200, data: Data(#"{"valid":true,"isActive":true,"plan":"premium"}"#.utf8))
  }
}

final class RevenueCatSDKTests: XCTestCase {
  private let definitions: [IAPDefinition] = [
    .init(id: "monthly", alias: "pro", type: .subscription, group: "storage"),
    .init(id: "unlock", alias: "lifetime", type: .nonConsumable),
  ]
  @MainActor func testRevenueCatCustomerUpdates() async throws {
    let sdk = SDKFixture()
    let transport = SDKVerifier()
    let store = RevenueCatSDKStore(
      platform: .ios,
      configuration: .init(
        apiKey: "generic-fixture", iosApiKey: "ios-fixture", androidApiKey: "android-fixture",
        appUserId: "account-1"), sdk: sdk)
    let client = PurchaseCenter(store: store, transport: transport)
    let all = await client.events()
    let scoped = await client.events(for: "pro")
    try await client.register(definitions)
    try await client.initialize()
    try await client.initialize()
    let configured = await sdk.configured
    let user = await sdk.userID
    XCTAssertEqual(configured, ["ios-fixture"])
    XCTAssertEqual(user, "account-1")
    try await client.refresh()
    let product = await client.get("pro")
    XCTAssertEqual(product?.listing?.priceMicros, 9_990_000)
    XCTAssertEqual(product?.listing?.subscriptionPeriod, .monthly)
    XCTAssertEqual(product?.listing?.introPrice, "$0.00")
    XCTAssertEqual(product?.canPurchase, true)
    let timestamp = Date(timeIntervalSince1970: 1_780_000_000)
    let expiry = timestamp.addingTimeInterval(31 * 86400)
    let tx = IAPTransaction(
      id: "store-101", productId: "monthly", purchaseTime: timestamp, isValid: true)
    let url = try XCTUnwrap(URL(string: "https://example.test/subscriptions"))
    let info = RevenueCatCustomerInfo(
      activeEntitlements: [.init(productIdentifier: "monthly", expirationDate: expiry)],
      managementURL: url)
    await sdk.order(.purchased(tx, info))
    let order = await client.order("pro")
    XCTAssertTrue(order.success)
    XCTAssertEqual(order.product?.state, .owned)
    XCTAssertEqual(order.transaction?.id, tx.id)
    XCTAssertEqual(order.transaction?.purchaseTime, timestamp)
    XCTAssertEqual(order.transaction?.expirationTime, expiry)
    let verification = try await client.verify(
      "pro", url: try XCTUnwrap(URL(string: "https://example.test/verify")),
      additionalData: ["userId": "account-1"])
    XCTAssertTrue(verification.valid)
    XCTAssertEqual(verification.plan, "premium")
    let requests = await transport.requests
    XCTAssertEqual(requests.count, 1)
    let data = try XCTUnwrap(requests.first?.httpBody)
    let request = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(request["platform"] as? String, "ios")
    XCTAssertEqual(request["alias"] as? String, "pro")
    XCTAssertEqual(request["productId"] as? String, "monthly")
    XCTAssertEqual(request["userId"] as? String, "account-1")
    let management = await sdk.lastListener
    XCTAssertNotNil(management)
    await sdk.emit(
      .init(
        activeSubscriptions: ["monthly"], allPurchasedProductIdentifiers: ["monthly", "unlock"]))
    let owned = try await client.restore()
    XCTAssertEqual(owned.map(\.id), ["monthly", "unlock"])
    await sdk.emit(
      .init(
        allPurchasedProductIdentifiers: ["monthly", "unlock"],
        activeEntitlements: [.init(productIdentifier: "monthly", isActive: false)]))
    let expired = await client.get("pro")
    let retained = await client.get("lifetime")
    XCTAssertEqual(expired?.state, .valid)
    XCTAssertEqual(expired?.owned, false)
    XCTAssertEqual(retained?.owned, true)
    var opened: [URL] = []
    try await client.manageSubscriptions { opened.append($0) }
    XCTAssertEqual(opened, [url])
    await sdk.enableManagement()
    try await client.manageSubscriptions { opened.append($0) }
    XCTAssertEqual(opened, [url])
    await client.destroy()
    let removed = await sdk.removed
    XCTAssertEqual(removed, ["listener-1"])
    var kinds: [IAPEvent.Kind] = []
    for await event in all where event.kind != .updated { kinds.append(event.kind) }
    XCTAssertEqual(kinds, [.ready, .approved, .finished, .restored, .expired])
    var aliases: [IAPEvent.Kind] = []
    for await event in scoped {
      XCTAssertEqual(event.product?.id, "monthly")
      if event.kind != .updated { aliases.append(event.kind) }
    }
    XCTAssertEqual(aliases, [.approved, .finished, .expired])
    try await client.register(definitions)
    try await client.initialize()
    await management?(info)
    let stale = await client.get("pro")
    XCTAssertEqual(stale?.state, .registered)
    XCTAssertEqual(stale?.owned, false)
    await client.destroy()
  }

  @MainActor func testRevenueCatCancellationAndInvalidReceipts() async throws {
    let sdk = SDKFixture()
    let store = RevenueCatSDKStore(
      platform: .android,
      configuration: .init(iosApiKey: "ios-fixture", androidApiKey: "android-fixture"), sdk: sdk)
    let client = PurchaseCenter(store: store, transport: SDKVerifier())
    let scoped = await client.events(for: "pro")
    try await client.register(definitions)
    try await client.initialize()
    let key = await sdk.configured
    let user = await sdk.userID
    XCTAssertEqual(key, ["android-fixture"])
    XCTAssertNil(user)
    let missing = await client.order("pro")
    XCTAssertEqual(missing.error?.code, "PRODUCT_NOT_FOUND")
    try await client.refresh()
    let cancelled: [RevenueCatPurchaseFailure] = [
      .init(code: "1", message: "Stopped"),
      .init(code: "PURCHASE_CANCELLED_ERROR", message: "Stopped"),
      .init(code: "other", message: "Dismissed", userCancelled: true),
      .init(code: "other", message: "User cancelled the purchase"),
    ]
    for reason in cancelled {
      await sdk.reject(reason)
      let result = await client.order("pro")
      XCTAssertFalse(result.success)
      XCTAssertEqual(result.error?.code, "CANCELLED")
      XCTAssertEqual(result.product?.state, .cancelled)
    }
    await sdk.reject(.init(code: "OFFLINE", message: "Network unavailable"))
    let offline = await client.order("pro")
    XCTAssertEqual(offline.error?.code, "OFFLINE")
    XCTAssertEqual(offline.product?.state, .valid)
    await sdk.order(
      .purchased(
        .init(id: "wrong", productId: "unlock", isValid: true),
        .init(activeSubscriptions: ["monthly"])))
    let rejected = await client.order("pro")
    XCTAssertEqual(rejected.error?.code, "E_VERIFICATION_FAILED")
    XCTAssertEqual(rejected.product?.owned, false)
    await client.destroy()
    var kinds: [IAPEvent.Kind] = []
    for await event in scoped where event.kind != .updated { kinds.append(event.kind) }
    XCTAssertEqual(kinds, [.error, .cancelled, .cancelled, .cancelled, .cancelled, .error, .error])
    XCTAssertThrowsError(try RevenueCatSDKStore.Configuration().key(for: .ios))
    XCTAssertThrowsError(
      try RevenueCatSDKStore.Configuration(apiKey: "sk_" + "fixture").key(for: .ios))
    XCTAssertEqual(
      try RevenueCatSDKStore.Configuration(apiKey: "generic-fixture").key(for: .ios),
      "generic-fixture")
  }
}
