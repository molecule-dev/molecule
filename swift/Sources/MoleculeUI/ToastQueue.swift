import Foundation
import MoleculeCore
import Observation

@MainActor @Observable public final class ToastQueue {
  public enum Position: CaseIterable, Sendable {
    case topLeft, top, topRight, bottomLeft, bottom, bottomRight
  }
  public enum Status: String, CaseIterable, Sendable {
    case primary, secondary, success, warning, error, info
    public var urgent: Bool { self == .error || self == .warning }
  }
  public struct Entry: Identifiable, Sendable {
    public let id = UUID()
    public let handle: String
    public let title, message, closeLabel: String?
    public let status: Status
    public let dismissible: Bool
    public fileprivate(set) var timer: ToastCountdown
  }
  public var position: Position
  public private(set) var entries: [Entry] = []
  private let start = ContinuousClock.now
  private var inactive = false
  public var now: Duration { start.duration(to: .now) }
  public init(position: Position = .bottomRight) { self.position = position }
  @discardableResult public func addToast(
    id: String? = nil, title: String? = nil, description: String? = nil, children: String? = nil,
    status: Status = .info, duration: Duration = .seconds(5), dismissible: Bool = true,
    closeLabel: String? = nil, at time: Duration? = nil
  ) -> String {
    let time = time ?? now
    let handle = id ?? "toast-" + UUID().uuidString
    var timer = ToastCountdown(duration: duration, now: time)
    timer.setPaused(.background, inactive, now: time)
    entries.append(
      .init(
        handle: handle, title: title, message: description ?? children, closeLabel: closeLabel,
        status: status, dismissible: dismissible, timer: timer))
    return handle
  }
  public func removeToast(_ handle: String) { entries.removeAll { $0.handle == handle } }
  public func close(_ id: UUID) {
    guard let item = entries.first(where: { $0.id == id }), item.dismissible else { return }
    removeToast(item.handle)
  }
  public func pause(
    _ id: UUID, for reason: ToastCountdown.Pause, _ value: Bool, at time: Duration? = nil
  ) {
    guard let i = entries.firstIndex(where: { $0.id == id }) else { return }
    let current = time ?? now
    entries[i].timer.setPaused(reason, value, now: current)
  }
  public func background(_ value: Bool, at time: Duration? = nil) {
    inactive = value
    let current = time ?? now
    for i in entries.indices { entries[i].timer.setPaused(.background, value, now: current) }
  }
  public func expire(at time: Duration? = nil) {
    let current = time ?? now
    entries.removeAll { $0.timer.delay(at: current) == .zero }
  }
  public var nextDeadline: Duration? {
    let current = now
    return entries.compactMap { $0.timer.delay(at: current).map { current + $0 } }.min()
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension EnvironmentValues {
    @Entry public var moleculeToasts: ToastQueue? = nil
  }
  public struct MoleculeToastProvider<Content: View>: View {
    @State private var queue: ToastQueue
    private let content: Content
    public init(queue: ToastQueue, @ViewBuilder content: () -> Content) {
      _queue = State(initialValue: queue)
      self.content = content()
    }
    public var body: some View {
      content.environment(\.moleculeToasts, queue).overlay { MoleculeToastContainer(queue) }
    }
  }
  public struct MoleculeToastContainer: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.scenePhase) private var phase
    private let queue: ToastQueue
    public init(_ queue: ToastQueue) { self.queue = queue }
    private var alignment: Alignment {
      switch queue.position {
      case .topLeft: .topLeading
      case .top: .top
      case .topRight: .topTrailing
      case .bottomLeft: .bottomLeading
      case .bottom: .bottom
      case .bottomRight: .bottomTrailing
      }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        ForEach(queue.entries) { entry in ToastRow(queue: queue, item: entry) }
      }
      .padding(theme.spacing)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment)
      .onChange(of: phase, initial: true) { _, value in queue.background(value != .active) }
      .task(id: queue.nextDeadline) {
        guard let deadline = queue.nextDeadline else { return }
        do { try await Task.sleep(for: max(.zero, deadline - queue.now)) } catch { return }
        if !Task.isCancelled { queue.expire() }
      }
    }
  }
  private struct ToastRow: View {
    @Environment(\.moleculeTheme) var theme
    @AccessibilityFocusState private var reading: Bool
    @FocusState private var keyboard: Bool
    let queue: ToastQueue
    let item: ToastQueue.Entry
    var body: some View {
      HStack(spacing: theme.spacing) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let title = item.title { Text(title).bold() }
          if let message = item.message { Text(message) }
        }.accessibilityElement(children: .combine).accessibilityFocused($reading)
        if item.dismissible {
          MoleculeButton(
            item.closeLabel ?? t("ui.toast.dismiss", defaultValue: "Dismiss"),
            id: item.handle + "-dismiss", variant: .ghost
          ) { queue.close(item.id) }.focused($keyboard)
        }
      }
      .padding(theme.spacing)
      .foregroundStyle(theme.color("text"))
      .background(theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
      .overlay(
        RoundedRectangle(cornerRadius: theme.radius).stroke(theme.color(item.status.rawValue))
      )
      .accessibilityIdentifier(item.handle)
      .onHover { queue.pause(item.id, for: .hover, $0) }
      .onChange(of: reading || keyboard) { _, value in queue.pause(item.id, for: .focus, value) }
      .onAppear {
        var announcement = AttributedString(
          [item.title, item.message].compactMap { $0 }.joined(separator: " "))
        announcement.accessibilitySpeechAnnouncementPriority = item.status.urgent ? .high : .default
        AccessibilityNotification.Announcement(announcement).post()
      }
    }
  }
#endif
