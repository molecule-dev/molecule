import Foundation
import MoleculeCore
import Observation

/// Keep close actions scoped to one presentation, including async menu actions
/// that finish after the user has opened another panel.
@MainActor @Observable public final class UserMenuController {
  public struct Selection: Identifiable, Sendable, Equatable {
    public let id: String
    public let label: String
    public var disabled: Bool
    public init(_ id: String, label: String, disabled: Bool = false) {
      self.id = id
      self.label = label
      self.disabled = disabled
    }
  }
  public enum Key: Sendable { case up, down, home, end, escape, activate }
  public private(set) var items: [Selection]
  public private(set) var focused: String?
  public private(set) var presentation: UUID?
  public var open: Bool { presentation != nil }
  public private(set) var restoreFocus = false
  public let action = RendererAction()
  private var enabled: [String] { items.filter { !$0.disabled }.map(\.id) }
  public init(items: [Selection] = []) { self.items = items }
  public func update(_ items: [Selection]) {
    self.items = items
    if open && !enabled.contains(where: { $0 == focused }) { focused = enabled.first }
  }
  public func present(last: Bool = false) {
    guard !open else { return }
    presentation = UUID()
    restoreFocus = false
    focused = last ? enabled.last : enabled.first
  }
  public func close(restore: Bool = true) {
    guard open else { return }
    presentation = nil
    focused = nil
    restoreFocus = restore
  }
  public func closeAction() -> @MainActor @Sendable () -> Void {
    let key = presentation
    return { [weak self] in
      guard let self, let key, self.presentation == key else { return }
      self.close()
    }
  }
  @discardableResult public func press(_ key: Key) -> String? {
    if !open {
      if key == .up || key == .down || key == .activate { present(last: key == .up) }
      return nil
    }
    let ids = enabled
    switch key {
    case .activate: return focused
    case .escape: close()
    case .home: focused = ids.first
    case .end: focused = ids.last
    case .up, .down:
      if let focused, let index = ids.firstIndex(of: focused) {
        self.focused = ids[(index + ids.count + (key == .up ? -1 : 1)) % ids.count]
      }
    }
    return nil
  }
  public func choose(_ id: String, operation: RendererAction.Operation) async {
    guard open, enabled.contains(id), !action.busy else { return }
    close()
    await action.run(operation: operation)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeUserMenuPopoverTrigger<Label: View, Panel: View>: View {
    private let menu: UserMenuController
    private let label: Label
    private let panel: Panel
    @FocusState private var trigger: Bool
    public init(
      _ menu: UserMenuController, @ViewBuilder label: () -> Label, @ViewBuilder panel: () -> Panel
    ) {
      self.menu = menu
      self.label = label()
      self.panel = panel()
    }
    public var body: some View {
      Button {
        menu.open ? menu.close() : menu.present()
      } label: {
        label
      }
      .focused($trigger)
      .accessibilityIdentifier("user-menu")
      .accessibilityValue(
        Text(
          menu.open
            ? t("ui.expanded", defaultValue: "Expanded")
            : t("ui.collapsed", defaultValue: "Collapsed"))
      )
      .onKeyPress(.downArrow) {
        menu.present()
        return .handled
      }
      .onKeyPress(.upArrow) {
        menu.present(last: true)
        return .handled
      }
      .popover(
        isPresented: Binding(get: { menu.open }, set: { value in if !value { menu.close() } })
      ) {
        panel.environment(\.moleculePanelClose, menu.closeAction())
      }
      .onChange(of: menu.open) { _, open in if !open && menu.restoreFocus { trigger = true } }
      .onDisappear { menu.close(restore: false) }
    }
  }
  public struct MoleculeUserMenuPopoverPanel: View {
    @Environment(\.moleculeTheme) private var theme
    private let menu: UserMenuController
    private let choose: @MainActor (String) async throws -> Void
    @FocusState private var focused: String?
    public init(
      _ menu: UserMenuController, choose: @escaping @MainActor (String) async throws -> Void
    ) {
      self.menu = menu
      self.choose = choose
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(menu.items) { item in
          Button(item.label) {
            Task { await menu.choose(item.id) { try await choose(item.id) } }
          }.disabled(item.disabled || menu.action.busy).focused($focused, equals: item.id)
            .accessibilityIdentifier(item.id)
        }
      }.padding(theme.spacing)
        .onChange(of: menu.focused, initial: true) { _, id in focused = id }
        .onKeyPress(.upArrow) {
          menu.press(.up)
          return .handled
        }
        .onKeyPress(.downArrow) {
          menu.press(.down)
          return .handled
        }
        .onKeyPress(.escape) {
          menu.press(.escape)
          return .handled
        }
        .accessibilityIdentifier("user-menu-panel")
    }
  }
#endif
