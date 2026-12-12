import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

@MainActor private final class CommerceHistory {
  var selected = 0
  var desired: [Bool] = []
  var failures = 0
}

final class CommerceTests: XCTestCase {
  @MainActor func testListingCard() async throws {
    let source = try XCTUnwrap(URL(string: "https://example.org/photo"))
    let listing = Listing(
      "Brass lamp", subtitle: "Vintage", price: "$50", meta: "Used", source: source)
    XCTAssertEqual(listing.aspect, .standard)
    XCTAssertEqual(listing.alt, "")
    XCTAssertEqual(listing.source, source)
    XCTAssertEqual(listing.price, "$50")
    XCTAssertEqual(listing.meta, "Used")
    XCTAssertEqual(Listing.Aspect.allCases.map(\.ratio), [1, 4.0 / 3, 16.0 / 9, 1.5])
    XCTAssertEqual(
      Listing.Reaction(pressed: true, count: 0).toggled(), .init(pressed: false, count: 0))
    let events = CommerceHistory()
    let toggle = ListingReaction(
      .init(pressed: false, count: 0), activeLabel: "Remove", inactiveLabel: "Save",
      commit: { desired in
        events.desired.append(desired)
        if events.desired.count == 2 { throw URLError(.timedOut) }
        return .init(pressed: desired, count: 9)
      }, onError: { _ in events.failures += 1 })
    XCTAssertEqual(toggle.label, "Save")
    toggle.toggle()
    XCTAssertTrue(toggle.pending)
    XCTAssertEqual(toggle.value, .init(pressed: true, count: 1))
    XCTAssertEqual(toggle.label, "Remove")
    await toggle.flush()
    XCTAssertEqual(toggle.value, .init(pressed: true, count: 9))
    toggle.toggle()
    XCTAssertEqual(toggle.value, .init(pressed: false, count: 8))
    await toggle.flush()
    XCTAssertEqual(toggle.value, .init(pressed: true, count: 9))
    XCTAssertFalse(toggle.pending)
    XCTAssertEqual(events.failures, 1)
    XCTAssertEqual(events.desired, [true, false])
    toggle.toggle()
    toggle.toggle()
    await toggle.flush()
    XCTAssertEqual(events.desired, [true, false, false, true])
    XCTAssertNil(toggle.failure)
    XCTAssertEqual(toggle.value, .init(pressed: true, count: 9))
  }

  func testVendorCard() {
    var vendor = VendorProfile(
      "Acme Goods", detail: "Handmade", memberSince: "2010", rating: 4.25, reviewCount: 8)
    XCTAssertEqual(vendor.initials, "AG")
    XCTAssertEqual(vendor.detail, "Handmade")
    XCTAssertEqual(vendor.memberSince, "2010")
    XCTAssertEqual(vendor.ratingLabel, "4.3 (8)")
    vendor.rating = 3
    vendor.reviewCount = nil
    XCTAssertEqual(vendor.ratingLabel, "3.0")
    vendor.rating = nil
    XCTAssertNil(vendor.ratingLabel)
  }

  @MainActor func testJobListingRow() async {
    let events = CommerceHistory()
    let job = JobListing(
      "Designer", company: "Studio", location: "Paris", type: "Hybrid", salary: "€60k",
      postedAt: "Today"
    ) { events.selected += 1 }
    XCTAssertEqual(job.title, "Designer")
    XCTAssertEqual(job.company, "Studio")
    XCTAssertEqual(job.details, "Paris · Hybrid · €60k · Today")
    job.open?()
    XCTAssertEqual(events.selected, 1)
    XCTAssertNil(JobListing("Developer").open)
    XCTAssertEqual(JobListing("Developer", salary: "€50k").details, "€50k")
  }

  @MainActor func testSubscriptionPlanCard() async throws {
    let events = CommerceHistory()
    let fr = try Translations(locale: "fr")
    var plan = SubscriptionPlan(
      id: "team", name: "Team", price: "€10", interval: "Monthly", features: ["Sync", "Backup"])
    XCTAssertNil(plan.badgeLabel(fr))
    XCTAssertNil(plan.action)
    XCTAssertEqual(plan.features, ["Sync", "Backup"])
    plan.recommended = true
    XCTAssertEqual(plan.badgeLabel(fr), "Recommandé")
    plan.badge = "Founders"
    XCTAssertEqual(plan.badgeLabel(fr), "Founders")
    plan.cta = ListCommand(id: "buy", label: "Buy") { events.selected += 1 }
    plan.action?.perform { _ in XCTFail() }
    let url = try XCTUnwrap(URL(string: "https://example.org/checkout"))
    plan.cta?.destination = url
    plan.action?.perform { XCTAssertEqual($0, url) }
    XCTAssertEqual(events.selected, 1)
    plan.cta?.label = ""
    XCTAssertNil(plan.action)
  }

  func testPricingTable() {
    let plans = ["small", "medium", "large"].map { SubscriptionPlan(id: $0, name: $0, price: "$5") }
    let feature = PricingMatrix.Feature(
      "Backups",
      values: ["large": .text("Daily"), "medium": .included(true), "small": .included(false)],
      groupHeading: "Data")
    var table = PricingMatrix(plans: plans, features: [feature])
    XCTAssertEqual(table.features.first?.groupHeading, "Data")
    XCTAssertEqual(table.values(for: feature).map { $0?.label }, ["—", "✓", "Daily"])
    table.plans.reverse()
    XCTAssertEqual(table.values(for: feature).map { $0?.label }, ["Daily", "✓", "—"])
    XCTAssertEqual(table.values(for: .init("None", values: [:])), [nil, nil, nil])
  }

  func testLoyaltyTierBadge() throws {
    let fr = try Translations(locale: "fr")
    XCTAssertEqual(LoyaltyProgress.Tier.allCases.map(\.next), [.silver, .gold, .platinum, nil])
    XCTAssertEqual(
      LoyaltyProgress.Tier.allCases.map { $0.label(fr) }, ["Bronze", "Argent", "Or", "Platine"])
    XCTAssertEqual(Set(LoyaltyProgress.Tier.allCases.map(\.metal)).count, 4)
    var member = LoyaltyProgress(.silver)
    XCTAssertEqual(member.progress, 0)
    XCTAssertNil(member.percent)
    XCTAssertNil(member.detail(fr))
    member.points = 30
    member.threshold = 80
    XCTAssertEqual(member.progress, 0.375)
    XCTAssertEqual(member.percent, 38)
    XCTAssertEqual(member.group(fr), "Argent étage")
    XCTAssertEqual(member.progressLabel(fr), "Progrès vers Or")
    XCTAssertEqual(member.detail(fr), "50 à Or")
    member.nextTierLabel = "Diamond"
    member.tierLabel = "Premier"
    XCTAssertEqual(member.detail(fr), "50 à Diamond")
    XCTAssertEqual(member.name(fr), "Premier")
    member.points = 100
    XCTAssertEqual(member.percent, 100)
    XCTAssertEqual(member.remaining, 0)
    member.points = -5
    XCTAssertEqual(member.progress, 0)
    member.threshold = 0
    XCTAssertNil(member.remaining)
    member.threshold = -1
    XCTAssertNil(member.percent)
    let top = LoyaltyProgress(.platinum, points: 100, threshold: 500)
    XCTAssertNil(top.percent)
    XCTAssertNil(top.progressLabel(fr))
    XCTAssertEqual(top.detail(fr), "Niveau supérieur atteint")
  }

  func testOrderTimeline() {
    var order = OrderHistory(
      [
        .init(id: "one", label: "Paid", completed: true),
        .init(id: "two", label: "Packing", detail: "In stock", current: true),
        .init(id: "three", label: "Delivered"),
      ], eta: "Tomorrow")
    XCTAssertEqual(order.orientation, .horizontal)
    XCTAssertEqual(order.eta, "Tomorrow")
    XCTAssertEqual(order.steps[1].detail, "In stock")
    XCTAssertEqual(order.steps.map(\.dot), ["success", "info", "border"])
    XCTAssertEqual(order.steps.indices.map(order.connector(at:)), ["success", "border", nil])
    order.orientation = .vertical
    order.steps[1].completed = true
    XCTAssertEqual(order.steps[1].dot, "info")
    XCTAssertEqual(order.connector(at: 1), "success")
    XCTAssertNil(order.connector(at: -1))
  }

  @MainActor func testTickerRow() async throws {
    let fr = try Translations(locale: "fr")
    let us = try Translations(locale: "en-US")
    let events = CommerceHistory()
    var quote = MarketQuote("ACME", price: "$90", name: "Acme Goods", changePct: 1.5) {
      events.selected += 1
    }
    XCTAssertEqual(quote.change(us), "1.50%")
    XCTAssertEqual(quote.direction, .up)
    XCTAssertEqual(quote.directionLabel(fr), "Hausse")
    quote.changePct = -0.75
    XCTAssertEqual(quote.change(us), "-0.75%")
    XCTAssertTrue(try XCTUnwrap(quote.change(fr)).contains("0,75"))
    XCTAssertEqual(quote.directionLabel(fr), "Baisse")
    quote.changeDisplay = "-3 pts"
    XCTAssertEqual(quote.accessibleValue(fr), "$90 Baisse -3 pts")
    quote.changeDisplay = nil
    quote.changePct = 0
    XCTAssertEqual(quote.directionLabel(fr), "Inchangé")
    for value in [Double.nan, .infinity, -.infinity] {
      quote.changePct = value
      XCTAssertNil(quote.change())
      XCTAssertEqual(quote.accessibleValue(), "$90")
    }
    quote.open?()
    XCTAssertEqual(events.selected, 1)
  }

  func testTransactionsTable() throws {
    let utc = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
    let fr = try Translations(locale: "fr-FR")
    let us = try Translations(locale: "en-US")
    var row = TransactionLedger.Row(
      id: "1", date: .text("2026-03-15"), description: "Taxi", categoryKey: "Travel",
      categoryLabel: "Travel", account: "Checking", amount: -12.50)
    var ledger = TransactionLedger([row], translations: us)
    XCTAssertEqual(ledger.amount(row), "-$12.50")
    XCTAssertEqual(ledger.date(row, timeZone: utc), "Mar 15, 2026")
    XCTAssertEqual(ledger.category(row).symbol, "receipt")
    ledger.categories["travel"] = .init(background: "infoLight", color: "info", symbol: "car")
    XCTAssertEqual(ledger.category(row).symbol, "car")
    ledger.translations = fr
    XCTAssertEqual(
      TransactionLedger.Column.allCases.map(ledger.header),
      ["Date", "Description", "Catégorie", "Compte", "Montant"])
    XCTAssertEqual(ledger.retry, "Réessayer")
    ledger.currency = "EUR"
    XCTAssertTrue(ledger.amount(row).contains("12,50"))
    XCTAssertTrue(ledger.amount(row).contains("€"))
    XCTAssertTrue(ledger.date(row, timeZone: utc).contains("mars"))
    row.isIncome = true
    XCTAssertEqual(
      ledger.amount(row) { n in
        XCTAssertEqual(n, -12.50)
        return "custom"
      }, "+custom")
    row.date = .text("2026-03-15T12:33:44.123Z")
    XCTAssertNotNil(row.date.date)
    row.date = .value(Date(timeIntervalSince1970: 0))
    XCTAssertTrue(ledger.date(row, timeZone: utc).contains("1970"))
    row.date = .text("2026-02-31")
    XCTAssertEqual(ledger.date(row), "")
    row.amount = .nan
    XCTAssertEqual(ledger.amount(row), "")
    XCTAssertEqual(ledger.date(row) { _ in "Unknown" }, "Unknown")
    ledger.retryLabel = "Retry now"
    ledger.headers[.date] = "When"
    XCTAssertEqual(ledger.header(.date), "When")
    XCTAssertEqual(ledger.retry, "Retry now")
    XCTAssertEqual(ledger.phase(hasEmptyState: true), .table)
    ledger.rows = []
    XCTAssertEqual(ledger.phase(hasEmptyState: false), .table)
    XCTAssertEqual(ledger.phase(hasEmptyState: true), .empty)
    ledger.error = "Offline"
    XCTAssertEqual(ledger.phase(hasEmptyState: true), .failure("Offline"))
    ledger.loading = true
    XCTAssertEqual(ledger.phase(hasEmptyState: true), .loading)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension CommerceTests {
    @MainActor func testNativeCommerceViews() async {
      let icon = AnyView(Image(systemName: "cart"))
      let listing = Listing("Lamp")
      _ =
        MoleculeListingGrid { MoleculeListingCard("Lamp") { MoleculeListingCardBody(listing) } }
        .body
      _ = MoleculeListingCardMedia(listing, media: icon, overlay: icon).body
      _ = MoleculeListingCardActions(.stacked) { icon }.body
      _ = MoleculeVendorCard(.init("Store"), badges: icon, actions: icon).body
      _ = MoleculeJobListingRow(.init("Design"), leading: icon, actions: icon, tags: icon).body
      let plan = SubscriptionPlan(id: "one", name: "Pro", price: "$10")
      _ = MoleculeSubscriptionPlanCard(plan).body
      _ = MoleculePricingTable(.init(plans: [plan], features: [])).body
      _ = MoleculeLoyaltyTierBadge(.init(.bronze)).body
      _ = MoleculeOrderTimeline(.init([])).body
      _ =
        MoleculeTickerRow(.init("TEST", price: "$3"), icon: icon, sparkline: icon, meta: icon).body
      _ = MoleculeTransactionsTable(.init([]), emptyState: icon, footer: icon).body
    }
  }
#endif
