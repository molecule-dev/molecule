import Foundation

/// A keyboard command scoped to the focused view. Handlers never receive unrelated keystrokes.
public struct Shortcut: Sendable {
  let identity = UUID()
  public let keys: [String]
  public let description: String?
  public let scope: String
  public let preventDefault: Bool
  let handler: @MainActor @Sendable () -> Void
  public init(
    _ keys: [String], description: String? = nil, scope: String = "all",
    preventDefault: Bool = true, handler: @escaping @MainActor @Sendable () -> Void
  ) {
    self.keys = keys.flatMap(Self.expand)
    self.description = description
    self.scope = scope
    self.preventDefault = preventDefault
    self.handler = handler
  }
  public static func expand(_ value: String) -> [String] {
    let key = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !key.isEmpty else { return [] }
    if key.contains("mod+") {
      return ["ctrl", "command"].map { key.replacingOccurrences(of: "mod+", with: $0 + "+") }
    }
    return [key]
  }
}

@MainActor public protocol KeyboardShortcuts: AnyObject, Sendable {
  func register(_ shortcut: Shortcut) -> UUID
  func unregister(_ id: UUID)
  func unregister(keys: String)
  func unregisterAll()
  func dispatch(_ combination: String, editable: Bool) -> Bool
  func release(_ combination: String)
  func isPressed(_ key: String) -> Bool
  func enable()
  func disable()
}

@MainActor public final class ShortcutRegistry: KeyboardShortcuts {
  public struct Registration: Sendable, Equatable {
    public let keys, scope: String
    public let description: String?
    public let enabled: Bool
  }
  private var stacks = [String: [(UUID, Shortcut)]]()
  private var pressed = Set<String>()
  public var scope: String
  public private(set) var enabled: Bool
  public init(scope: String = "all", enabled: Bool = true) {
    self.scope = scope
    self.enabled = enabled
  }
  @discardableResult public func register(_ shortcut: Shortcut) -> UUID { registerMany([shortcut]) }
  @discardableResult public func registerMany(_ shortcuts: [Shortcut]) -> UUID {
    let id = UUID()
    for shortcut in shortcuts {
      for key in shortcut.keys { stacks[key, default: []].append((id, shortcut)) }
    }
    return id
  }
  public func unregister(_ id: UUID) {
    for key in Array(stacks.keys) {
      stacks[key]?.removeAll { $0.0 == id }
      if stacks[key]?.isEmpty == true {
        stacks[key] = nil
        pressed.remove(key)
      }
    }
  }
  public func unregister(keys: String) {
    for key in Shortcut.expand(keys) {
      stacks[key] = nil
      pressed.remove(key)
    }
  }
  public func unregisterAll() {
    stacks.removeAll()
    pressed.removeAll()
  }
  public func getAll() -> [Registration] {
    stacks.keys.sorted().compactMap { key in
      guard let item = stacks[key]?.last?.1 else { return nil }
      return Registration(
        keys: key, scope: item.scope, description: item.description, enabled: enabled)
    }
  }
  public func enable() { enabled = true }
  public func disable() {
    enabled = false
    pressed.removeAll()
  }
  public func isPressed(_ key: String) -> Bool { pressed.contains(key.lowercased()) }
  public func release(_ combination: String) { pressed.remove(combination.lowercased()) }
  @discardableResult public func dispatch(_ combination: String, editable: Bool = false) -> Bool {
    let key = combination.lowercased()
    guard enabled, !editable, let shortcut = stacks[key]?.last?.1,
      shortcut.scope == "all" || shortcut.scope == scope
    else { return false }
    pressed.insert(key)
    shortcut.handler()
    return shortcut.preventDefault
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension View {
    /// Install on one focusable container. Pass the current editor focus state when a text field is active.
    public func moleculeShortcuts(_ registry: any KeyboardShortcuts, editable: Bool = false)
      -> some View
    {
      onKeyPress(phases: [.down, .up]) { press in
        var keys = [String]()
        if press.modifiers.contains(.control) { keys.append("ctrl") }
        if press.modifiers.contains(.command) { keys.append("command") }
        if press.modifiers.contains(.option) { keys.append("alt") }
        let key = press.characters.lowercased()
        if press.modifiers.contains(.shift), key.first?.isPunctuation != true {
          keys.append("shift")
        }
        keys.append(key)
        let combo = keys.joined(separator: "+")
        if press.phase == .up {
          registry.release(combo)
          return .ignored
        }
        return registry.dispatch(combo, editable: editable) ? .handled : .ignored
      }
    }
  }
#endif
