import Foundation
import Observation

/// One owner per scope. The trigger drives the clock so removing the view also cancels its task.
@Observable @MainActor public final class TooltipScope {
  public static let shared = TooltipScope()
  public private(set) var owner: UUID?
  public private(set) var visible = false
  public private(set) var deadline: ContinuousClock.Instant?
  public init() {}
  public func enter(_ id: UUID, delay: Duration = .zero, now: ContinuousClock.Instant = .now) {
    if owner == id, visible {
      deadline = nil
      return
    }
    owner = id
    visible = delay <= .zero
    deadline = visible ? nil : now.advanced(by: delay)
  }
  public func leave(_ id: UUID, now: ContinuousClock.Instant = .now) {
    guard owner == id else { return }
    guard visible else {
      dismiss(id)
      return
    }
    deadline = now.advanced(by: .milliseconds(150))
  }
  public func keepVisible(_ id: UUID) {
    if owner == id, visible { deadline = nil }
  }
  public func advance(_ id: UUID, now: ContinuousClock.Instant = .now) {
    guard owner == id, let deadline, deadline <= now else { return }
    if visible {
      dismiss(id)
    } else {
      visible = true
      self.deadline = nil
    }
  }
  public func dismiss(_ id: UUID) {
    guard owner == id else { return }
    owner = nil
    visible = false
    deadline = nil
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeCore

  public struct MoleculeTooltip<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(TooltipScope.self) private var customScope: TooltipScope?
    @State private var id = UUID()
    @FocusState private var focused: Bool
    private let hint: String
    private let content: Content
    private let help: AnyView
    private let delay: Duration
    private let placement: KitOverlay.Placement
    private var scope: TooltipScope { customScope ?? .shared }
    private var owns: Bool { scope.owner == id }
    public init(
      _ hint: String, placement: KitOverlay.Placement = .top, delay: Duration = .zero,
      @ViewBuilder content: () -> Content
    ) {
      self.init(hint, placement: placement, delay: delay, content: content, help: { Text(hint) })
    }
    public init<Help: View>(
      _ hint: String, placement: KitOverlay.Placement = .top, delay: Duration = .zero,
      @ViewBuilder content: () -> Content, @ViewBuilder help: () -> Help
    ) {
      self.hint = hint
      self.content = content()
      self.placement = placement
      self.delay = delay
      self.help = AnyView(help())
    }
    private var alignment: Alignment {
      switch placement {
      case .top: .top
      case .bottom: .bottom
      case .topStart: .topLeading
      case .topEnd: .topTrailing
      case .bottomStart: .bottomLeading
      case .bottomEnd: .bottomTrailing
      case .left: .leading
      case .right: .trailing
      }
    }
    public var body: some View {
      let gap = theme.spacing
      let edge = placement
      content.focused($focused)
        .accessibilityHint(hint)
        .onHover { inside in
          if inside { scope.enter(id, delay: delay) } else { scope.leave(id) }
        }
        .onChange(of: focused) { _, value in
          if value { scope.enter(id, delay: delay) } else { scope.dismiss(id) }
        }
        .simultaneousGesture(TapGesture().onEnded { scope.dismiss(id) })
        .simultaneousGesture(LongPressGesture().onEnded { _ in scope.enter(id) })
        .overlay(alignment: alignment) {
          if owns && scope.visible {
            help.font(theme.captionFont).padding(theme.spacing)
              .foregroundStyle(theme.color("text"))
              .background(theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
              .fixedSize()
              .alignmentGuide(.top) { d in d.height + gap }
              .alignmentGuide(.bottom) { _ in -gap }
              .alignmentGuide(.leading) { d in edge == .left ? d.width + gap : 0 }
              .alignmentGuide(.trailing) { d in edge == .right ? -gap : d.width }
              .onHover { inside in
                if inside { scope.keepVisible(id) } else { scope.leave(id) }
              }
              .accessibilityAction(.escape) { scope.dismiss(id) }
          }
        }
        .background {
          if owns {
            Button(t("ui.tooltip.dismiss", defaultValue: "Dismiss tooltip")) { scope.dismiss(id) }
              .keyboardShortcut(.cancelAction).frame(width: 0, height: 0).clipped()
              .accessibilityHidden(true).allowsHitTesting(false)
          }
        }
        .zIndex(owns && scope.visible ? 1 : 0)
        .task(id: owns ? scope.deadline : nil) {
          guard owns, let deadline = scope.deadline else { return }
          do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
          if !Task.isCancelled { scope.advance(id) }
        }
        .onDisappear { scope.dismiss(id) }
    }
  }
#endif
