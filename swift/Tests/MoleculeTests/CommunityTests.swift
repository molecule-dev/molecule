import Foundation
import MoleculeAuth
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor BillingFixture: HTTPTransport {
  var requests: [URLRequest] = []
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    let data: String
    if request.httpMethod == "GET" {
      data =
        #"{"data":[{"key":"pro","name":"Pro","perSeat":true,"prices":[{"period":"month","price":"$10","stripePriceId":"monthly"},{"period":"year","price":"$100","savings":"2 months","stripePriceId":"annual"}],"limits":{"seats":10,"mail":true,"quota":999999,"storage":null}},{"key":"free","name":"Free","prices":[{"period":"month","price":"$0","stripePriceId":null}],"limits":{}}]}"#
    } else {
      data =
        requests.count == 2 ? #"{"checkoutUrl":"https://example.com/pay"}"# : #"{"updated":true}"#
    }
    return HTTPResult(status: 200, data: Data(data.utf8))
  }
}

final class CommunityTests: XCTestCase {
  func testModerationQueue() {
    let reports: [ModerationReview.Item] = [
      .init(id: "a", kind: .comment, preview: "First", reason: "Duplicate", reportedAt: "Today"),
      .init(
        id: "b", kind: .image, preview: "Second", reason: "Spam", reportedAt: "Today",
        severity: .high),
    ]
    var review = ModerationReview(reports, allowEscalation: true)
    XCTAssertEqual(review.items.map { $0.severity.token }, ["info", "error"])
    review.toggle("a")
    XCTAssertTrue(review.partial)
    XCTAssertTrue(review.take(.mute).isEmpty)
    review.toggleAll()
    XCTAssertTrue(review.all)
    review.items.removeFirst()
    XCTAssertEqual(review.take(.escalate), ["b"])
    XCTAssertTrue(review.selected.isEmpty)
    review.loading = true
    review.toggle("b")
    XCTAssertTrue(review.take(.approve).isEmpty)
    review.loading = false
    review.toggleAll()
    review.toggleAll()
    XCTAssertFalse(review.all)
    XCTAssertTrue(review.selected.isEmpty)
  }

  func testIntegrationCard() {
    var card = IntegrationStatus("Reader")
    XCTAssertFalse(card.available)
    let disconnected = card.label
    card.status = .connected
    XCTAssertNotEqual(card.label, disconnected)
    card.actionLabel = "Open"
    XCTAssertTrue(card.available)
    card.loading = true
    XCTAssertFalse(card.available)
    card.loading = false
    card.disabled = true
    XCTAssertFalse(card.available)
  }

  func testLegalPages() {
    let terms = LegalDocument(.terms)
    let privacy = LegalDocument(.privacy, appName: "Sample")
    XCTAssertFalse(terms.blocks.isEmpty)
    XCTAssertFalse(privacy.blocks.isEmpty)
    XCTAssertNotEqual(terms.title, privacy.title)
    XCTAssertEqual(terms.kind.module, "termsOfService")
    XCTAssertEqual(privacy.kind.module, "privacyPolicy")
    let document = LegalDocument(
      .privacy, appName: "A <B>",
      html: "<h2>Policy</h2><p>{{appName}} &amp; <strong>you</strong></p><ul><li>Entry</li></ul>")
    XCTAssertEqual(
      document.blocks, [.heading("Policy"), .paragraph("A <B> & you"), .bullet("Entry")])
  }

  func testPlanUpdatedPage() throws {
    let base = try XCTUnwrap(URL(string: "https://example.com/api"))
    let url = try XCTUnwrap(
      URL(
        string:
          "https://example.com/thanks?provider=stripe&session_id=first&token=last&view=full#top"))
    var plan = PaymentReturn(url: url, provider: "fallback")
    XCTAssertEqual(plan.phase, .waiting)
    let request = try XCTUnwrap(plan.begin(baseURL: base, userID: "u"))
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.url?.path, "/api/users/u/verify-payment/stripe")
    XCTAssertEqual(
      try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody)),
      ["subscriptionId": "first"])
    XCTAssertNil(try plan.begin(baseURL: base, userID: "u"))
    plan.finish(status: 403)
    XCTAssertEqual(plan.phase, .failed)
    XCTAssertNil(try plan.begin(baseURL: base, userID: "u"))
    XCTAssertNotNil(try plan.begin(baseURL: base, userID: "u", retry: true))
    plan.finish(status: 200)
    XCTAssertEqual(plan.phase, .verified)
    XCTAssertEqual(plan.cleaned.absoluteString, "https://example.com/thanks?view=full#top")
    XCTAssertNil(try plan.begin(baseURL: base, userID: "u", retry: true))
    XCTAssertEqual(PaymentReturn(url: url, verify: false).phase, .idle)
    XCTAssertEqual(PaymentReturn(url: base).phase, .idle)
    var invalid = PaymentReturn(url: url)
    XCTAssertThrowsError(try invalid.begin(baseURL: base, userID: "../escape"))
  }

  func testPricingPage() async throws {
    let http = BillingFixture()
    let api = PlanCatalog.Client(
      baseURL: try XCTUnwrap(URL(string: "https://example.com/api")), transport: http)
    var catalog = PlanCatalog(try await api.fetch())
    XCTAssertTrue(catalog.yearly)
    let tier = try XCTUnwrap(catalog.tiers.first)
    XCTAssertEqual(catalog.price(for: tier)?.price, "$10")
    catalog.period = .year
    let price = try XCTUnwrap(catalog.price(for: tier))
    XCTAssertEqual(price.savings, "2 months")
    XCTAssertEqual(catalog.price(for: catalog.tiers[1])?.period, .month)
    XCTAssertEqual(tier.limits?["mail"]?.label, "✓")
    XCTAssertEqual(tier.limits?["quota"]?.label, "∞")
    XCTAssertEqual(tier.limits?["storage"]?.label, "—")
    let redirect = try await api.checkout(price)
    XCTAssertEqual(redirect, .redirect(try XCTUnwrap(URL(string: "https://example.com/pay"))))
    let update = try await api.checkout(price)
    XCTAssertEqual(update, .updated)
    let requests = await http.requests
    XCTAssertEqual(
      requests.map { $0.url?.path },
      ["/api/billing/tiers", "/api/billing/checkout", "/api/billing/checkout"])
    XCTAssertEqual(
      try JSONDecoder().decode([String: String].self, from: XCTUnwrap(requests[1].httpBody)),
      ["priceId": "annual"])
    XCTAssertNil(PlanCatalog.safeRedirect("//elsewhere"))
    XCTAssertNil(PlanCatalog.safeRedirect("/\\elsewhere"))
    XCTAssertNil(PlanCatalog.safeRedirect("javascript:void(0)"))
    XCTAssertEqual(PlanCatalog.safeRedirect("/account")?.path, "/account")
  }

  func testMedicationRow() {
    var record = MedicationRecord("Sample")
    XCTAssertTrue(record.supply.isEmpty)
    record.dosage = "One unit"
    record.form = "Tablet"
    XCTAssertEqual(record.details, "One unit · Tablet")
    record.refills = 0
    XCTAssertTrue(record.supply.contains("0"))
    XCTAssertFalse(record.supply.hasPrefix(" · "))
    record.supplyDays = 12
    XCTAssertTrue(record.supply.contains("12"))
    XCTAssertEqual(record.supply.components(separatedBy: " · ").count, 2)
  }

  func testMuscleGroupBadge() {
    XCTAssertEqual(MuscleGroup.allCases.count, 12)
    XCTAssertEqual(Set(MuscleGroup.allCases.map(\.label)).count, 12)
    XCTAssertEqual(MuscleGroup.chest.regions, [CGRect(x: 9, y: 6.5, width: 6, height: 3)])
    for group in MuscleGroup.allCases {
      XCTAssertFalse(group.regions.isEmpty)
      for rectangle in group.regions {
        XCTAssertTrue(CGRect(x: 0, y: 0, width: 24, height: 24).contains(rectangle))
        XCTAssertFalse(rectangle.isEmpty)
      }
      if group.regions.count == 2 {
        XCTAssertEqual(group.regions[0].minX + group.regions[1].maxX, 24, accuracy: 0.0001)
      }
    }
  }

  func testVideoCallControls() {
    var controls = CallControls(audio: true, video: false)
    XCTAssertFalse(controls.apply(.share))
    controls.sharing = false
    XCTAssertTrue(controls.apply(.share))
    XCTAssertEqual(controls.sharing, true)
    XCTAssertTrue(controls.apply(.video))
    XCTAssertTrue(controls.video)
    XCTAssertTrue(controls.apply(.audio))
    XCTAssertFalse(controls.audio)
    XCTAssertTrue(controls.apply(.leave))
    XCTAssertFalse(controls.apply(.leave))
    XCTAssertFalse(controls.apply(.video))
    var person = CallControls.Participant("Taylor")
    XCTAssertEqual(person.label, person.name)
    person.local = true
    XCTAssertNotEqual(person.label, person.name)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension CommunityTests {
    @MainActor func testAppleCommunity() async throws {
      let base = try XCTUnwrap(URL(string: "https://example.com/api"))
      let client = PlanCatalog.Client(baseURL: base, transport: BillingFixture())
      _ = MoleculeModerationQueue(.constant(ModerationReview([])), perform: { _, _ in }).body
      _ = MoleculeIntegrationCard(IntegrationStatus("Calendar")).body
      _ = MoleculeLegalPage(LegalDocument(.terms)).body
      _ = MoleculeLegalModalLinks(appName: "Sample").body
      _ =
        MoleculePlanUpdatedPage(
          .constant(PaymentReturn(url: base)), userID: "a", client: client, verified: { _ in },
          navigate: { _ in }
        ).body
      _ = MoleculePricingPage(client: client, tiers: [], complete: { _ in }).body
      _ = MoleculeMedicationRow(MedicationRecord("Example")).body
      _ = MoleculeMuscleGroupBadge(.forearms).body
      _ =
        MoleculeVideoCallControls(
          .constant(CallControls(audio: true, video: true)), action: { _ in }
        ).body
      _ =
        MoleculeParticipantTile(
          .init("Taylor"), hasVideo: false, video: { EmptyView() }, avatar: { Text(verbatim: "T") }
        ).body
    }
  }
#endif
