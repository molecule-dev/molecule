#if canImport(SwiftUI)
  import MoleculeCore
  import SwiftUI

  public struct MoleculeAppHeader<Actions: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let title: String
    let actions: Actions

    public init(_ title: String, @ViewBuilder actions: () -> Actions) {
      self.title = title
      self.actions = actions()
    }

    public var body: some View {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: theme.spacing) {
          heading.fixedSize()
          Spacer()
          actions.fixedSize()
        }
        VStack(alignment: .leading, spacing: theme.spacing) {
          heading
          actions
        }
      }
      .padding(theme.spacing)
      .foregroundStyle(theme.color("text"))
      .background(theme.color("surface"))
    }

    private var heading: some View {
      Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
    }
  }

  public struct MoleculeUserMenu: View {
    let name: String
    let settings: () -> Void
    let signOut: () -> Void

    public init(name: String, settings: @escaping () -> Void, signOut: @escaping () -> Void) {
      self.name = name
      self.settings = settings
      self.signOut = signOut
    }

    public var body: some View {
      Menu {
        Button(t("settingsContainer.aria.settings", defaultValue: "Settings"), action: settings)
          .accessibilityIdentifier("button-user-settings")
        Button(t("settings.logOut", defaultValue: "Sign out"), action: signOut)
          .accessibilityIdentifier("button-user-logout")
      } label: {
        Label(name, systemImage: "person.circle")
      }
      .accessibilityLabel(Text(t("userMenu.panelLabel", defaultValue: "Account menu")))
      .accessibilityValue(Text(name))
      .accessibilityIdentifier("menu-user")
    }
  }

  /// Present with sheet(isPresented:) so the system manages focus containment and dismissal.
  public struct MoleculeModal<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moleculeTheme) private var theme
    let title: String
    let content: Content

    public init(_ title: String, @ViewBuilder content: () -> Content) {
      self.title = title
      self.content = content()
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        MoleculeAppHeader(title) {
          MoleculeButton(
            t("ui.modal.close", defaultValue: "Close"), id: "modal-close", variant: .ghost
          ) {
            dismiss()
          }.keyboardShortcut(.cancelAction)
        }
        ScrollView { content }
      }
      .padding(theme.spacing)
      .background(theme.color("background"))
      .accessibilityAddTraits(.isModal)
    }
  }

  public struct MoleculeToast: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.scenePhase) private var phase
    @AccessibilityFocusState private var focused: Bool
    @State private var countdown: ToastCountdown?
    let message: String
    let duration: Duration
    let dismiss: () -> Void
    @State private var start = ContinuousClock.now
    private var now: Duration { start.duration(to: .now) }

    public init(_ message: String, duration: Duration = .zero, dismiss: @escaping () -> Void) {
      self.message = message
      self.duration = duration
      self.dismiss = dismiss
    }

    public var body: some View {
      HStack(spacing: theme.spacing) {
        Text(message).accessibilityFocused($focused)
        MoleculeButton(
          t("ui.toast.dismiss", defaultValue: "Dismiss"), id: "toast-dismiss", variant: .ghost
        ) { close() }
      }
      .padding(theme.spacing)
      .foregroundStyle(theme.color("text"))
      .background(theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
      .onHover { countdown?.setPaused(.hover, $0, now: now) }
      .onChange(of: focused) { _, value in countdown?.setPaused(.focus, value, now: now) }
      .onChange(of: phase) { _, value in
        countdown?.setPaused(.background, value != .active, now: now)
      }
      .onChange(of: message, initial: true) { _, _ in restart() }
      .onChange(of: duration) { _, _ in restart() }
      .task(id: countdown) {
        guard let delay = countdown?.delay(at: now) else { return }
        do { try await Task.sleep(for: delay) } catch { return }
        if !Task.isCancelled { close() }
      }
    }

    private func restart() {
      countdown = ToastCountdown(duration: duration, now: now)
      countdown?.setPaused(.background, phase != .active, now: now)
      countdown?.setPaused(.focus, focused, now: now)
    }

    private func close() {
      if countdown?.dismiss() == true { dismiss() }
    }
  }
#endif
