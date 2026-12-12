import Foundation
import MoleculeCore

public struct NativeModalOptions: Equatable, Sendable {
  public enum Size: String, Sendable, CaseIterable { case sm, md, lg, xl, full }
  public enum ClosePlacement: Sendable { case hidden, header, floating }
  public var size: Size
  public var showCloseButton, closeOnOverlayClick, closeOnEscape, centered, preventScroll: Bool
  public var closeLabel, accessibilityLabel: String?
  public var focus: KitLayers.Trap
  public init(
    size: Size = .md, showCloseButton: Bool = true, closeOnOverlayClick: Bool = true,
    closeOnEscape: Bool = true, centered: Bool = true, preventScroll: Bool = true,
    closeLabel: String? = nil, accessibilityLabel: String? = nil, focus: KitLayers.Trap = .init()
  ) {
    self.size = size
    self.showCloseButton = showCloseButton
    self.closeOnOverlayClick = closeOnOverlayClick
    self.closeOnEscape = closeOnEscape
    self.centered = centered
    self.preventScroll = preventScroll
    self.closeLabel = closeLabel
    self.accessibilityLabel = accessibilityLabel
    self.focus = focus
  }
  public func closePlacement(title: String?) -> ClosePlacement {
    guard showCloseButton else { return .hidden }
    return title?.isEmpty == false ? .header : .floating
  }
  public func label(title: String?) -> String {
    accessibilityLabel ?? (title?.isEmpty == false ? title : nil)
      ?? t("ui.modal.label", defaultValue: "Dialog")
  }
  public func layer(_ id: String) -> KitLayers.Layer {
    .init(
      id, kind: .modal, dismissKey: closeOnEscape, dismissBackdrop: closeOnOverlayClick,
      lockScroll: preventScroll, focus: focus)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeModal<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moleculeTheme) private var theme
    let title: String?
    let options: NativeModalOptions
    let content: Content
    let footer: AnyView?
    let onClose: (() -> Void)?
    public init(
      _ title: String? = nil, options: NativeModalOptions = .init(), onClose: (() -> Void)? = nil,
      @ViewBuilder content: () -> Content
    ) {
      self.title = title
      self.options = options
      self.onClose = onClose
      self.content = content()
      self.footer = nil
    }
    public init<Footer: View>(
      _ title: String? = nil, options: NativeModalOptions = .init(), onClose: (() -> Void)? = nil,
      @ViewBuilder content: () -> Content, @ViewBuilder footer: () -> Footer
    ) {
      self.title = title
      self.options = options
      self.onClose = onClose
      self.content = content()
      self.footer = AnyView(footer())
    }
    private func close() {
      if let onClose { onClose() } else { dismiss() }
    }
    private var closeButton: some View {
      MoleculeButton(
        options.closeLabel ?? t("ui.modal.close", defaultValue: "Close"), id: "modal-close",
        variant: .ghost
      ) { close() }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let title, !title.isEmpty {
          MoleculeAppHeader(title) {
            if options.showCloseButton { closeButton }
          }
        }
        ViewThatFits(in: .vertical) {
          if options.size != .full {
            content.frame(maxWidth: .infinity, alignment: .leading).fixedSize(
              horizontal: false, vertical: true)
          }
          ScrollView { content.frame(maxWidth: .infinity, alignment: .leading) }
        }
        if let footer { footer }
      }
      .overlay(alignment: .topTrailing) {
        if options.closePlacement(title: title) == .floating { closeButton }
      }
      .padding(theme.spacing)
      .frame(
        maxWidth: options.size == .full
          ? .infinity : theme.breakpoints[options.size.rawValue].map { CGFloat($0) }
      )
      .background(theme.color("background"))
      .accessibilityElement(children: .contain)
      .accessibilityLabel(options.label(title: title))
      .accessibilityAddTraits(.isModal)
      .interactiveDismissDisabled(!options.closeOnOverlayClick)
      .background {
        if options.closeOnEscape {
          Button(t("ui.modal.close", defaultValue: "Close")) { close() }
            .keyboardShortcut(.cancelAction).frame(width: 0, height: 0).clipped()
            .accessibilityHidden(true).allowsHitTesting(false)
        }
      }
    }
  }

  /// Hosts the dialog and opener in a single focus scope. Bind controls to the supplied focus keys.
  public struct MoleculeModalHost<Background: View, Content: View, Footer: View>: View {
    @Binding private var open: Bool
    @State private var stack = KitLayers()
    @State private var id = UUID().uuidString
    let title: String?
    let options: NativeModalOptions
    let onClose: () -> Void
    let background: (FocusState<String?>.Binding) -> Background
    let content: (FocusState<String?>.Binding) -> Content
    let footer: (FocusState<String?>.Binding) -> Footer
    public init(
      _ title: String? = nil, open: Binding<Bool>, options: NativeModalOptions = .init(),
      onClose: @escaping () -> Void = {},
      @ViewBuilder background: @escaping (FocusState<String?>.Binding) -> Background,
      @ViewBuilder content: @escaping (FocusState<String?>.Binding) -> Content,
      @ViewBuilder footer: @escaping (FocusState<String?>.Binding) -> Footer
    ) {
      self.title = title
      _open = open
      self.options = options
      self.onClose = onClose
      self.background = background
      self.content = content
      self.footer = footer
    }
    private func close() {
      guard open else { return }
      stack.close(id)
      open = false
      onClose()
    }
    public var body: some View {
      MoleculeLayerHost(
        stack: $stack, onDismiss: { _ in close() }, content: background,
        surface: { layer, focus in
          MoleculeModal(
            title, options: options, onClose: { close() }, content: { content(focus) },
            footer: { footer(focus) }
          )
          .focusable().focused(focus, equals: layer.id)
          .frame(maxHeight: .infinity, alignment: options.centered ? .center : .top)
          .allowsHitTesting(open)
        }
      )
      .onChange(of: open, initial: true) { _, value in
        if value { stack.present(options.layer(id)) } else { stack.close(id) }
      }
      .onChange(of: options) { _, updated in
        if open, stack.top != updated.layer(id) {
          let previous = stack.focused
          stack.close(id)
          stack.present(updated.layer(id))
          stack.focus(previous)
        }
      }
    }
  }
#endif
