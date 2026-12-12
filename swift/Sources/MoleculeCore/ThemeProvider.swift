import Foundation
import Observation

@MainActor @Observable public final class ThemeProvider {
  public struct Variant: Equatable, Sendable {
    public let name: String
    public let tokens: MoleculeTheme
    public var mode: String { tokens.isDark ? "dark" : "light" }
    public init(_ name: String, _ tokens: MoleculeTheme) {
      self.name = name
      self.tokens = tokens
    }
  }
  public static let bond = Bond<ThemeProvider>("theme-provider")
  public static let standard = [Variant("light", MoleculeTheme()), Variant("dark", .dark)]
  public static let glass = [Variant("light", .glass), Variant("dark", .glassDark)]
  public let themes: [Variant]
  public let serverTheme: Variant
  public private(set) var current: Variant
  private let storage: (any Storage)?
  private let key: String
  private var listeners = [UUID: AsyncStream<Variant>.Continuation]()
  package var observerCount: Int { listeners.count }
  private var generation: UInt64 = 0
  public init(
    themes: [Variant] = ThemeProvider.standard, preferred: String = "light",
    storage: (any Storage)? = nil, key: String = "molecule-theme"
  ) {
    let choices = themes.isEmpty ? Self.standard : themes
    self.themes = choices
    serverTheme = choices.first { $0.name == preferred } ?? choices[0]
    current = serverTheme
    self.storage = storage
    self.key = key
  }
  public func restore(systemDark: Bool? = nil) async {
    let version = generation
    let saved = try? await storage?.get(key, as: String.self)
    guard version == generation else { return }
    let preferred =
      themes.first { $0.name == saved } ?? themes.first { $0.tokens.isDark == systemDark }
    publish(preferred ?? serverTheme)
  }
  private func publish(_ value: Variant) {
    generation &+= 1
    current = value
    for listener in listeners.values { listener.yield(value) }
  }
  public func setTheme(_ value: Variant) async throws {
    publish(value)
    try await storage?.set(value.name, for: key)
  }
  public func setTheme(_ name: String) async throws {
    if let match = themes.first(where: { $0.name == name }) { try await setTheme(match) }
  }
  public func toggleMode() async throws {
    if let match = themes.first(where: { $0.mode != current.mode }) { try await setTheme(match) }
  }
  public func subscribe() -> AsyncStream<Variant> {
    let (stream, listener) = AsyncStream<Variant>.makeStream(bufferingPolicy: .bufferingNewest(1))
    let id = UUID()
    listeners[id] = listener
    listener.onTermination = { [weak self] _ in Task { @MainActor in self?.listeners[id] = nil } }
    return stream
  }

  /// Zero-specificity defaults for embedded documents. Host styles can override every mode.
  public func stylesheet(prefix: String = "mol") throws -> String {
    guard prefix.wholeMatch(of: /[a-zA-Z][a-zA-Z0-9-]*/) != nil else {
      throw CocoaError(.formatting)
    }
    func declarations(_ theme: MoleculeTheme) -> String {
      var rows = [String]()
      func group<T>(_ group: String, _ entries: [String: T], _ render: (T) -> String) {
        for key in entries.keys.sorted() {
          let name = key.replacing(/[A-Z]/) { "-" + $0.output.lowercased() }
          if let value = entries[key] {
            rows.append("  --\(prefix)-\(group)-\(name): \(render(value));")
          }
        }
      }
      func number(_ value: Double) -> String { String(value).replacing(/\.0$/, with: "") }
      func pixels(_ value: Double) -> String { value == 0 ? "0" : number(value) + "px" }
      group("color", theme.colors) { $0 }
      group("spacing", theme.spacingScale, pixels)
      group("radius", theme.radii, pixels)
      group("shadow", theme.shadows) { $0 }
      group("font", theme.typography.fontFamily) { $0 }
      group("text", theme.typography.fontSize) { $0 }
      group("font-weight", theme.typography.fontWeight) { String($0) }
      group("leading", theme.typography.lineHeight, number)
      group("breakpoint", theme.breakpoints, pixels)
      group("transition", theme.transitions) { $0 }
      group("z", theme.zIndex) { String($0) }
      return rows.joined(separator: "\n")
    }
    let base = themes.first { !$0.tokens.isDark } ?? themes[0]
    let root = ":where(:root) {\n" + declarations(base.tokens) + "\n}"
    let modes = themes.map {
      ":where([data-\(prefix)-mode=\"\($0.mode)\"]) {\n" + declarations($0.tokens) + "\n}"
    }
    return ([root] + modes).joined(separator: "\n\n")
  }
}
