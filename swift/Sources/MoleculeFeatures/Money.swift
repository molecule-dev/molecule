import Foundation
import MoleculeCore

public struct Price: Sendable {
  public var amount: Double
  public var original: Double?
  public var currency: String
  public var locale: Locale
  public init(
    _ amount: Double, original: Double? = nil, currency: String = "USD", locale: Locale = .current
  ) {
    self.amount = amount
    self.original = original
    self.currency = currency
    self.locale = locale
  }
  public var discount: (saved: Double, percent: Double)? {
    guard amount.isFinite, let original, original.isFinite, original > amount else { return nil }
    let saved = original - amount
    return (saved, original > 0 ? (saved / original * 100).rounded() : 0)
  }
  public func format(_ value: Double, compact: Bool = false) -> String {
    guard value.isFinite else { return "" }
    let style = FloatingPointFormatStyle<Double>.Currency(code: currency, locale: locale)
    if compact {
      if #available(macOS 15, iOS 18, *) {
        return value.formatted(style.notation(.compactName).precision(.fractionLength(0...1)))
      }
      // Currency notation arrived later than compact decimal notation. Preserve
      // the locale's sign, decimal separator and currency placement on older SDKs.
      let compactAmount = value.formatted(
        .number.locale(locale).notation(.compactName).precision(.fractionLength(0...1)))
      let formatter = NumberFormatter()
      formatter.locale = locale
      formatter.numberStyle = .currency
      formatter.currencyCode = currency
      if let symbol = formatter.currencySymbol,
        let sample = formatter.string(from: 1), sample.hasSuffix(symbol)
      {
        return compactAmount + "\u{00a0}" + symbol
      }
      return (formatter.currencySymbol ?? currency) + compactAmount
    }
    return value.formatted(style)
  }
}
public enum TransactionKind: String, Sendable, CaseIterable {
  case income, expense, transfer, other
  public func title(_ overrides: [Self: String] = [:]) -> String {
    overrides[self] ?? t("amountInput.type." + rawValue, defaultValue: rawValue.capitalized)
  }
}
public struct AmountDraft: Sendable {
  public private(set) var text: String
  public private(set) var amount: Double?
  public init(_ value: Double? = nil) {
    amount = value
    text = value.map { String($0) } ?? ""
  }
  @discardableResult public mutating func edit(_ input: String, separator: String = ".") -> Bool {
    if input.isEmpty {
      amount = nil
      text = ""
      return true
    }
    let normalized = input.replacingOccurrences(of: separator, with: ".")
    guard let number = Double(normalized), number.isFinite else { return false }
    amount = number
    text = input
    return true
  }
}

public struct Adjustment: Sendable {
  public let bounds: ClosedRange<Double>
  public let step: Double
  public let bipolar: Bool
  public init(_ bounds: ClosedRange<Double> = -100...100, step: Double = 1, bipolar: Bool = true) {
    self.bounds = bounds
    self.step = step
    self.bipolar = bipolar
  }
  public func snap(_ value: Double) -> Double {
    let low = bounds.lowerBound
    let high = bounds.upperBound
    guard value.isFinite else { return low }
    let clamped = min(high, max(low, value))
    guard step > 0, step.isFinite else { return clamped }
    let result = low + ((clamped - low) / step).rounded() * step
    return min(high, max(low, (result * 1e12).rounded() / 1e12))
  }
  public var reset: Double { bipolar ? snap(0) : bounds.lowerBound }
  public func nudge(_ value: Double, forward: Bool, accelerated: Bool = false) -> Double {
    snap(value + (forward ? step : -step) * (accelerated ? 10 : 1))
  }
}

public struct PriceRange: Sendable {
  public let scale: Adjustment
  public private(set) var low, high: Double
  public init(bounds: ClosedRange<Double>, selection: ClosedRange<Double>, step: Double = 1) {
    scale = Adjustment(bounds, step: step, bipolar: false)
    low = scale.snap(selection.lowerBound)
    high = scale.snap(selection.upperBound)
  }
  public mutating func minimum(_ value: Double) { low = min(high, scale.snap(value)) }
  public mutating func maximum(_ value: Double) { high = max(low, scale.snap(value)) }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeCurrencyDisplay: View {
    @Environment(\.moleculeTheme) private var theme
    let price: Price
    let compact, showSavings: Bool
    let size: ControlSize
    let savingsLabel: ((Double, Double) -> String)?
    public init(
      _ price: Price, compact: Bool = false, showSavings: Bool = true, size: ControlSize = .regular,
      savingsLabel: ((Double, Double) -> String)? = nil
    ) {
      self.price = price
      self.compact = compact
      self.showSavings = showSavings
      self.size = size
      self.savingsLabel = savingsLabel
    }
    public var body: some View {
      HStack(alignment: .firstTextBaseline, spacing: theme.spacing) {
        Text(price.format(price.amount, compact: compact)).font(
          size == .small ? theme.captionFont : size == .regular ? theme.bodyFont : theme.headingFont
        ).bold()
        if let discount = price.discount, let original = price.original {
          Text(price.format(original, compact: compact)).strikethrough().font(theme.captionFont)
          if showSavings {
            Text(
              savingsLabel?(discount.saved, discount.percent) ?? "−" + discount.percent.formatted()
                + "%"
            ).font(theme.captionFont)
          }
        }
      }.accessibilityElement(children: .combine).accessibilityIdentifier("currency-display")
    }
  }
  public struct MoleculeAmountInput: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.locale) private var locale
    @Binding private var amount: AmountDraft
    let kind: Binding<TransactionKind>?
    let options: [TransactionKind]
    let overrides: [TransactionKind: String]
    let symbol, label: String
    let size: ControlSize
    public init(
      _ amount: Binding<AmountDraft>, kind: Binding<TransactionKind>? = nil,
      options: [TransactionKind] = [.income, .expense], overrides: [TransactionKind: String] = [:],
      symbol: String = "$", label: String? = nil, size: ControlSize = .large
    ) {
      self._amount = amount
      self.kind = kind
      self.options = options
      self.overrides = overrides
      self.symbol = symbol
      self.label = label ?? t("amountInput.ariaLabel", defaultValue: "Amount")
      self.size = size
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let kind {
          Picker(label, selection: kind) {
            ForEach(options, id: \.self) { option in Text(option.title(overrides)).tag(option) }
          }.pickerStyle(.segmented)
        }
        HStack(spacing: theme.spacing) {
          Text(symbol)
          TextField(
            label,
            text: Binding(
              get: { amount.text },
              set: { _ = amount.edit($0, separator: locale.decimalSeparator ?? ".") })
          ).controlSize(size).accessibilityIdentifier("amount-input")
        }
      }
    }
  }
  public struct MoleculePriceRangeSlider: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var range: PriceRange
    let label: String?
    let format: (Double) -> String
    public init(
      _ range: Binding<PriceRange>, label: String? = nil,
      format: @escaping (Double) -> String = { "$" + $0.formatted() }
    ) {
      self._range = range
      self.label = label
      self.format = format
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let label { Text(label).font(theme.captionFont) }
        HStack {
          Text(format(range.low))
          Slider(
            value: Binding(get: { range.low }, set: { range.minimum($0) }), in: range.scale.bounds
          ) { Text(t("priceRangeSlider.aria.minimum", defaultValue: "Minimum")) }
          .accessibilityValue(Text(format(range.low)))
          Slider(
            value: Binding(get: { range.high }, set: { range.maximum($0) }), in: range.scale.bounds
          ) { Text(t("priceRangeSlider.aria.maximum", defaultValue: "Maximum")) }
          .accessibilityValue(Text(format(range.high)))
          Text(format(range.high))
        }
      }.accessibilityIdentifier("price-range-slider")
    }
  }
  public struct MoleculeAdjustmentSlider: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var value: Double
    let label, id: String
    let scale: Adjustment
    let format: (Double) -> String
    let onReset: (() -> Void)?
    public init(
      _ label: String, value: Binding<Double>, scale: Adjustment = Adjustment(), unit: String = "",
      id: String = "adjustment-slider", format: ((Double) -> String)? = nil,
      onReset: (() -> Void)? = nil
    ) {
      self.label = label
      self._value = value
      self.scale = scale
      self.id = id
      self.format = format ?? { $0.formatted() + unit }
      self.onReset = onReset
    }
    private func reset() { if let onReset { onReset() } else { value = scale.reset } }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        Text(label)
        Slider(value: Binding(get: { value }, set: { value = scale.snap($0) }), in: scale.bounds)
          .overlay { if scale.bipolar { Divider().allowsHitTesting(false) } }
          .accessibilityLabel(Text(label)).accessibilityValue(Text(format(value)))
          .accessibilityAdjustableAction { direction in
            value = scale.nudge(value, forward: direction == .increment)
          }
          .onTapGesture(count: 2, perform: reset)
        Text(format(value)).font(theme.captionFont)
        Button(t("adjustmentSlider.reset", defaultValue: "Reset"), action: reset)
      }.accessibilityIdentifier(id)
    }
  }
#endif
