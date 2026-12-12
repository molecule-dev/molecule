import MoleculeCore
import MoleculeFeatures
import XCTest

final class IndicatorTests: XCTestCase {
  func testNotificationBadge() {
    XCTAssertNil(NotificationCounter(0).display)
    XCTAssertNil(NotificationCounter(-1).accessibleLabel)
    XCTAssertEqual(NotificationCounter(0, hideOnZero: false).display, "0")
    XCTAssertEqual(NotificationCounter(99).display, "99")
    let overflow = NotificationCounter(101)
    XCTAssertEqual(overflow.display, "99+")
    XCTAssertEqual(overflow.accessibleLabel, "101")
    XCTAssertEqual(overflow.variant, .error)
    XCTAssertEqual(overflow.placement, .topRight)
    XCTAssertEqual(NotificationCounter(20, maximum: 9).display, "9+")
    XCTAssertEqual(
      IndicatorTone.allCases.map(\.notificationFill),
      ["success", "warning", "error", "info", "surfaceSecondary"])
    XCTAssertEqual(NotificationDot().diameter, 8)
    XCTAssertEqual(NotificationDot().position, .inline)
    XCTAssertNil(NotificationDot(visible: false).diameter)
    let dot = NotificationDot(variant: .info, size: 12, position: .corner)
    XCTAssertEqual(dot.position, .corner)
    XCTAssertEqual(dot.diameter, 12)
    XCTAssertEqual(dot.variant.notificationFill, "info")
    XCTAssertEqual(NotificationCounter.Placement.allCases.map(\.top), [true, true, false, false])
    XCTAssertEqual(NotificationCounter.Placement.allCases.map(\.right), [true, false, true, false])
  }

  func testStatusBadge() {
    let neutral = StatusLabel("Paused")
    XCTAssertEqual(neutral.kind, .neutral)
    XCTAssertEqual(neutral.display, "Paused")
    XCTAssertEqual(neutral.dotToken, "secondary")
    XCTAssertEqual(
      IndicatorTone.allCases.map(\.color), ["success", "warning", "error", "info", "secondary"])
    for kind in IndicatorTone.allCases {
      let status = StatusLabel("Ready", kind: kind, appearance: .uppercasePill)
      XCTAssertEqual(status.display, "READY")
      XCTAssertEqual(status.title, "Ready")
      XCTAssertEqual(status.dotToken, kind.color)
      XCTAssertNil(StatusLabel("Ready", kind: kind, dot: false).dotToken)
    }
  }

  func testTrendChip() {
    XCTAssertEqual(TrendMetric(-1).direction.tone, .error)
    XCTAssertEqual(TrendMetric(-0.0).accessibleLabel, "– 0%")
    XCTAssertEqual(TrendMetric(0).direction.tone.color, "secondary")
    XCTAssertEqual(TrendMetric(4.5).direction.tone, .success)
    XCTAssertEqual(TrendMetric(-14, prefix: "Net ", suffix: " USD").accessibleLabel, "Net ▼ 14 USD")
    XCTAssertEqual(TrendMetric(-11, direction: .up).accessibleLabel, "▲ 11%")
    let chip = TrendMetric(3.2, direction: .flat, suffix: "", variant: .pill, label: "No change")
    XCTAssertEqual(chip.direction, .flat)
    XCTAssertEqual(chip.variant, .pill)
    XCTAssertEqual(chip.accessibleLabel, "No change")
    XCTAssertEqual(chip.amount, "3.2")
    XCTAssertEqual(TrendMetric(1e-6).amount, "0.000001%")
    XCTAssertEqual(TrendMetric(1e-7).amount, "1e-7%")
  }

  func testStatusSummary() throws {
    let en = try Translations(locale: "en")
    let fr = try Translations(locale: "fr")
    XCTAssertEqual(
      ServiceStatus.allCases.map { $0.label(en) },
      [
        "Major outage", "Partial outage", "Degraded performance", "Under maintenance",
        "Operational",
      ])
    XCTAssertEqual(ServiceStatus.majorOutage.label(fr), "Panne majeure")
    XCTAssertEqual(
      ServiceStatus.allCases.map(\.tone), [.error, .warning, .warning, .info, .success])
    var summary = ServiceSummary([])
    XCTAssertEqual(summary.overall, .operational)
    for status in ServiceStatus.allCases.reversed() {
      summary.groups.append(
        .init(
          id: status.rawValue, name: "Region",
          components: [.init(id: "api", name: "API", status: status, subtitle: "Gateway")]))
      XCTAssertEqual(summary.overall, status)
    }
    summary.groups.reverse()
    XCTAssertEqual(summary.overall, .majorOutage)
    summary.overallStatus = .maintenance
    XCTAssertEqual(summary.overall, .maintenance)
    XCTAssertEqual(summary.groups.first?.components.first?.subtitle, "Gateway")
  }

  func testHeroMetricCard() throws {
    let fr = try Translations(locale: "fr")
    let up = HeroMetric.Trend(.up, delta: "+2.4%")
    let down = HeroMetric.Trend(.down, delta: "-12 bpm")
    XCTAssertEqual(up.label(fr), "Tendance à la hausse")
    XCTAssertEqual(down.label(fr), "Tendance à la baisse")
    XCTAssertEqual(up.glyph, "▲")
    XCTAssertEqual(down.glyph, "▼")
    var metric = HeroMetric(
      "Pulse", value: "68", unit: "bpm", subtitle: "Daily average", trend: down)
    XCTAssertEqual(metric.visibleTrend?.delta, "-12 bpm")
    XCTAssertEqual(metric.visibleUnit, "bpm")
    XCTAssertEqual(metric.display(), "68")
    XCTAssertEqual(metric.visibleSubtitle, "Daily average")
    XCTAssertNil(metric.colorToken)
    for (accent, expected) in [
      "primary": "primary", "success": "success", "danger": "error", "neutral": "secondary",
      "info": "info", "warning": "warning", "#123456": "#123456",
    ] {
      metric.accent = accent
      XCTAssertEqual(metric.colorToken, expected)
    }
    metric.loading = true
    XCTAssertEqual(metric.display(fr), "Chargement de la métrique…")
    XCTAssertNil(metric.visibleTrend)
    XCTAssertNil(metric.visibleUnit)
    XCTAssertNil(metric.visibleSubtitle)
    XCTAssertEqual(metric.accessory(hasRing: true, hasIcon: true), .progressRing)
    XCTAssertEqual(metric.accessory(hasRing: false, hasIcon: true), .icon)
    XCTAssertNil(metric.accessory(hasRing: false, hasIcon: false))
  }

  func testKpiCard() {
    var metric = KpiMetric("Orders", value: "80")
    XCTAssertEqual(metric.label, "Orders")
    XCTAssertFalse(metric.hasDetail)
    XCTAssertFalse(metric.emphasizeValue)
    XCTAssertFalse(metric.hoverLift)
    XCTAssertNil(metric.accent)
    metric.upperLabel = true
    metric.accentSide = .left
    metric.trend = TrendMetric(-5, direction: .up, suffix: " orders")
    XCTAssertTrue(metric.hasDetail)
    XCTAssertEqual(metric.label, "ORDERS")
    XCTAssertEqual(metric.accent, "primary")
    XCTAssertEqual(metric.trend?.amount, "5 orders")
    XCTAssertEqual(metric.trend?.direction.glyph, "▲")
    metric.trend = nil
    metric.subtitle = "Past week"
    metric.accentColor = "info"
    metric.accentSide = .top
    XCTAssertEqual(metric.accent, "info")
    XCTAssertTrue(metric.hasDetail)
    XCTAssertEqual(KpiMetric.Layout().columns, 4)
    XCTAssertEqual(KpiMetric.Layout().gap, .md)
    for n in 2...6 { XCTAssertEqual(KpiMetric.Layout(columns: n).columns, n) }
    let theme = MoleculeTheme()
    for gap in KpiMetric.Layout.Gap.allCases {
      XCTAssertEqual(KpiMetric.Layout(gap: gap).spacing(theme), theme.spacingScale[gap.rawValue])
    }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension IndicatorTests {
    @MainActor func testNativeIndicators() async {
      let icon = AnyView(Text("Example"))
      let count = NotificationCounter(42)
      let trend = TrendMetric(-1)
      let status = StatusLabel("Ready", kind: .success)
      _ = MoleculeNotificationBadge(count).body
      _ = MoleculeNotificationDot(.init(position: .corner)).body
      _ = MoleculeNotificationWrapper(count) { icon }.body
      _ = MoleculeStatusBadge(status, icon: icon).body
      _ = MoleculeStatusPill(status).body
      _ = MoleculeTrendChip(trend).body
      _ = MoleculeStatusSummary(.init([]), header: icon, footer: icon).body
      _ = MoleculeHeroMetricTrendChip(.init(.down, delta: "-2%")).body
      _ =
        MoleculeHeroMetricCard(
          .init("Sales", value: "4", accent: "danger"), progressRing: icon, icon: icon
        ) {}.body
      _ = MoleculeKpiCardTrend(trend).body
      _ =
        MoleculeKpiCardGrid {
          MoleculeKpiCard(.init("Sales", value: "12", trend: trend), icon: icon, action: icon)
        }.body
    }
  }
#endif
