import Foundation
import MoleculeCore

public struct ProgressMetric: Sendable, Equatable {
  public var value, maximum: Double
  public var label, valueLabel: String?
  public var color: String
  public init(
    _ value: Double, maximum: Double = 100, label: String? = nil, valueLabel: String? = nil,
    color: String = "primary"
  ) {
    self.value = value
    self.maximum = maximum
    self.label = label
    self.valueLabel = valueLabel
    self.color = color
  }
  public var fraction: Double { maximum == 0 ? 0 : min(1, max(0, value / maximum)) }
  public var accessibleName: String { label ?? t("progressBar.label", defaultValue: "Progress") }
  public func ring(index: Int, diameter: Double, stroke: Double, gap: Double) -> Ring? {
    let radius = (diameter - stroke) / 2 - Double(index) * (stroke + gap)
    guard index >= 0, stroke > 0, radius > 0 else { return nil }
    return Ring(
      radius: radius, fraction: min(1, max(0, value / (maximum > 0 ? maximum : 1))),
      label: label
        ?? t(
          "progressRings.ring", values: ["index": String(index + 1)], defaultValue: "Ring {{index}}"
        ))
  }
  public struct Ring: Sendable, Equatable {
    public let radius, fraction: Double
    public let label: String
    public var filledLength: Double { 2 * .pi * radius * fraction }
  }
}

public struct Achievement: Sendable, Equatable {
  public enum Status: Sendable, Equatable {
    case earned(String?)
    case progress(Double)
    case locked(String)
  }
  public var name: String
  public var detail, tier: String?
  public var status: Status
  public init(
    _ name: String, detail: String? = nil, tier: String? = nil, earned: Bool = false,
    earnedAt: String? = nil, progress: ProgressMetric? = nil, earnedLabel: String? = nil,
    lockedLabel: String? = nil
  ) {
    self.name = name
    self.detail = detail
    self.tier = tier
    if earned {
      let label = earnedLabel ?? t("achievementCard.earned", defaultValue: "Earned")
      status = .earned(earnedAt.map { label + " " + $0 })
    } else if let progress {
      status = .progress(progress.fraction)
    } else {
      status = .locked(lockedLabel ?? t("achievementCard.locked", defaultValue: "Locked"))
    }
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeProgressBar: View {
    @Environment(\.moleculeTheme) private var theme
    let metric: ProgressMetric
    let name, hint: String?
    let size: ControlSize
    public init(
      _ metric: ProgressMetric, size: ControlSize = .regular, accessibleName: String? = nil,
      hint: String? = nil
    ) {
      self.metric = metric
      self.size = size
      name = accessibleName
      self.hint = hint
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if metric.label != nil || metric.valueLabel != nil {
          HStack {
            if let label = metric.label { Text(label) }
            Spacer()
            if let value = metric.valueLabel { Text(value) }
          }.font(theme.captionFont)
        }
        ProgressView(value: metric.fraction).controlSize(size).tint(theme.color(metric.color))
      }.accessibilityElement(children: .ignore).accessibilityLabel(
        Text(name ?? metric.accessibleName)
      ).accessibilityHint(Text(hint ?? "")).accessibilityValue(
        Text(metric.fraction, format: .percent)
      ).accessibilityIdentifier("progress-bar")
    }
  }

  public struct MoleculeProgressRings: View {
    @Environment(\.moleculeTheme) private var theme
    let rings: [ProgressMetric]
    let diameter, stroke, gap: Double
    let rounded: Bool
    let label: String?
    let id: String
    public init(
      _ rings: [ProgressMetric], diameter: Double = 160, stroke: Double = 12, gap: Double = 4,
      rounded: Bool = true, label: String? = nil, id: String = "progress-rings"
    ) {
      self.rings = rings
      self.diameter = diameter
      self.stroke = stroke
      self.gap = gap
      self.rounded = rounded
      self.label = label
      self.id = id
    }
    public var body: some View {
      ZStack {
        ForEach(rings.indices, id: \.self) { index in
          if let ring = rings[index].ring(
            index: index, diameter: diameter, stroke: stroke, gap: gap)
          {
            ZStack {
              Circle().stroke(theme.color("border"), lineWidth: stroke)
              Circle().trim(from: 0, to: ring.fraction).stroke(
                theme.color(rings[index].color),
                style: StrokeStyle(lineWidth: stroke, lineCap: rounded ? .round : .butt)
              ).rotationEffect(.degrees(-90))
            }.frame(width: ring.radius * 2, height: ring.radius * 2).accessibilityElement(
              children: .ignore
            ).accessibilityLabel(Text(ring.label)).accessibilityValue(
              Text(ring.fraction, format: .percent))
          }
        }
      }.frame(width: diameter, height: diameter).accessibilityElement(children: .contain)
        .accessibilityIdentifier(id).accessibilityLabel(
          Text(
            label
              ?? t(
                "progressRings.summary", values: ["count": String(rings.count)],
                defaultValue: "Progress rings ({{count}} rings)")))
    }
  }

  public struct MoleculeAchievementCard<Icon: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let item: Achievement
    let icon: Icon
    public init(_ item: Achievement, @ViewBuilder icon: () -> Icon) {
      self.item = item
      self.icon = icon()
    }
    public var body: some View {
      MoleculeCard {
        HStack(alignment: .top, spacing: theme.spacing) {
          icon
          VStack(alignment: .leading, spacing: theme.spacing) {
            HStack {
              Text(item.name).font(theme.headingFont)
              if let tier = item.tier { Text(tier).font(theme.captionFont) }
            }
            if let detail = item.detail { Text(detail) }
            switch item.status {
            case .earned(let label): if let label { Text(label).font(theme.captionFont) }
            case .locked(let label): Text(label).font(theme.captionFont)
            case .progress(let value):
              MoleculeProgressBar(.init(value, maximum: 1), size: .small, accessibleName: item.name)
            }
          }
        }
      }.accessibilityElement(children: .combine).accessibilityIdentifier("achievement-card")
    }
  }
#endif

#if canImport(SwiftUI)
  public struct MoleculeProgressCard<Icon: View, Extras: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let title: String
    let detail: String?
    let metric: ProgressMetric
    let icon: Icon
    let extras: Extras
    public init(
      _ title: String, detail: String? = nil, metric: ProgressMetric, @ViewBuilder icon: () -> Icon,
      @ViewBuilder extras: () -> Extras
    ) {
      self.title = title
      self.detail = detail
      self.metric = metric
      self.icon = icon()
      self.extras = extras()
    }
    public var body: some View {
      MoleculeCard {
        HStack(spacing: theme.spacing) {
          icon
          VStack(alignment: .leading, spacing: theme.spacing) {
            Text(title).font(theme.headingFont)
            if let detail { Text(detail).font(theme.captionFont) }
          }
          Spacer()
          if let value = metric.valueLabel { Text(value).font(theme.captionFont) }
        }
        MoleculeProgressBar(
          .init(metric.value, maximum: metric.maximum, color: metric.color), accessibleName: title,
          hint: detail)
        extras
      }.accessibilityIdentifier("progress-card")
    }
  }
#endif
