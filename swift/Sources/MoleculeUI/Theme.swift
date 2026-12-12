import Foundation
import MoleculeCore

struct ThemeRGB: Equatable {
  let red: Double
  let green: Double
  let blue: Double

  let alpha: Double

  init?(_ value: String?) {
    guard let value else { return nil }
    if value.hasPrefix("rgba("), value.hasSuffix(")") {
      let fields = value.dropFirst(5).dropLast().split(separator: ",")
      let numbers = fields.compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
      guard fields.count == 4, numbers.count == 4,
        numbers.prefix(3).allSatisfy({ (0...255).contains($0) }),
        (0...1).contains(numbers[3])
      else { return nil }
      red = numbers[0] / 255
      green = numbers[1] / 255
      blue = numbers[2] / 255
      alpha = numbers[3]
      return
    }
    alpha = 1
    guard value.first == "#", value.count == 7, let bits = UInt32(value.dropFirst(), radix: 16)
    else { return nil }
    red = Double((bits >> 16) & 255) / 255
    green = Double((bits >> 8) & 255) / 255
    blue = Double(bits & 255) / 255
  }

  private init(red: Double, green: Double, blue: Double, alpha: Double) {
    self.red = red
    self.green = green
    self.blue = blue
    self.alpha = alpha
  }

  func over(_ other: ThemeRGB) -> ThemeRGB {
    ThemeRGB(
      red: red * alpha + other.red * (1 - alpha),
      green: green * alpha + other.green * (1 - alpha),
      blue: blue * alpha + other.blue * (1 - alpha), alpha: 1)
  }

  private var luminance: Double {
    func linear(_ v: Double) -> Double { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
  }

  func contrast(_ other: ThemeRGB) -> Double {
    (max(luminance, other.luminance) + 0.05) / (min(luminance, other.luminance) + 0.05)
  }
}

extension MoleculeTheme {
  package func foregroundToken(on background: String, preferred: String = "text") -> String {
    guard let surface = ThemeRGB(colors[background]), let backdrop = ThemeRGB(colors["background"])
    else { return preferred }
    let base = surface.over(backdrop)
    let candidates = [preferred, "text", "textInverse", "background", "surface"]
    for token in candidates {
      if let candidate = ThemeRGB(colors[token]), candidate.over(base).contrast(base) >= 4.5 {
        return token
      }
    }
    return candidates.max {
      (ThemeRGB(colors[$0])?.contrast(base) ?? 0) < (ThemeRGB(colors[$1])?.contrast(base) ?? 0)
    } ?? preferred
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  private struct ThemeKey: EnvironmentKey {
    static let defaultValue: MoleculeTheme? = nil
  }

  extension EnvironmentValues {
    /// Inherit an explicitly installed theme or follow system appearance.
    public var moleculeTheme: MoleculeTheme {
      get { self[ThemeKey.self] ?? (colorScheme == .dark ? .dark : MoleculeTheme()) }
      set { self[ThemeKey.self] = newValue }
    }
  }

  extension MoleculeTheme {
    public func color(_ token: String) -> Color {
      guard let rgb = ThemeRGB(colors[token]) else { return .primary }
      return Color(.sRGB, red: rgb.red, green: rgb.green, blue: rgb.blue, opacity: rgb.alpha)
    }

    /// Keep native drawing surfaces usable in an unconstrained stack.
    public var mediaMinimumHeight: CGFloat {
      max(touchMinimum, CGFloat(spacingScale["xxxl"] ?? spacing)) * 3
    }
    public var headingFont: Font { .headline }
    public var bodyFont: Font { .body }
    public var captionFont: Font { .callout }
    public var codeFont: Font { .system(.body, design: .monospaced) }
    var buttonFont: Font { .subheadline.weight(.medium) }
    var buttonRadius: CGFloat { 3 }
    var buttonPadding: CGFloat { 10 }
    var touchMinimum: CGFloat { 36 }
    var borderWidth: CGFloat { 1 }
  }

  private struct ThemePair: ViewModifier {
    @Environment(\.colorScheme) var scheme
    let light: MoleculeTheme
    let dark: MoleculeTheme

    func body(content: Content) -> some View {
      content.environment(\.moleculeTheme, scheme == .dark ? dark : light)
    }
  }

  extension View {
    public func moleculeTheme(light: MoleculeTheme, dark: MoleculeTheme) -> some View {
      modifier(ThemePair(light: light, dark: dark))
    }
  }
#endif
