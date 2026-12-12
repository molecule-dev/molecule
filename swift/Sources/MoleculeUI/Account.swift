import MoleculeAuth
import MoleculeCore

extension AccountForm {
  public enum Outcome: Equatable, Sendable {
    case authenticated(User)
    case sent, reset
    case updated(User)
    case changed
  }

  /// Send the validated snapshot after begin() has acquired the submission.
  public func perform(using model: any AuthProvider) async throws -> Outcome {
    guard submitting, errors.isEmpty else { throw SubmissionError.invalid }
    switch action {
    case .login:
      return .authenticated(
        try await model.signIn(
          email: address, password: password,
          twoFactorToken: needsSecondFactor ? twoFactor : nil))
    case .signup:
      return .authenticated(
        try await model.signUp(email: address, password: password, username: nil))
    case .forgot:
      try await model.forgotPassword(email: address)
      return .sent
    case .reset:
      try await model.resetPassword(token: resetToken, password: password)
      return .reset
    case .profile:
      return .updated(try await model.updateProfile(name: displayName))
    case .changePassword:
      try await model.changePassword(currentPassword: currentPassword, newPassword: password)
      return .changed
    }
  }

  public enum SubmissionError: Error { case invalid }

  var title: String {
    switch action {
    case .login: t("auth.login.signInButton", defaultValue: "Sign in")
    case .signup: t("auth.signup.createAccount", defaultValue: "Create account")
    case .forgot: t("auth.forgotPassword.sendResetLink", defaultValue: "Send reset link")
    case .reset: t("auth.resetPassword.button", defaultValue: "Reset password")
    case .profile: t("common.save", defaultValue: "Save")
    case .changePassword: t("settings.changePassword", defaultValue: "Change password")
    }
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  private struct AccountFields: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(AuthFormState.self) private var draft: AuthFormState?
    @State private var form: AccountForm
    @State private var attempted = false
    @State private var failure: String?
    @State private var success: String?
    let model: any AuthProvider
    let completion: (AccountForm.Outcome) -> Void
    let expired: () -> Void

    init(
      _ action: AccountForm.Action, model: any AuthProvider, name: String = "", token: String = "",
      expired: @escaping () -> Void = {}, completion: @escaping (AccountForm.Outcome) -> Void
    ) {
      var initial = AccountForm(action)
      initial.name = name
      initial.token = token
      _form = State(initialValue: initial)
      self.model = model
      self.expired = expired
      self.completion = completion
    }

    private func field(
      _ key: AccountForm.Field, _ label: String, _ text: Binding<String>,
      kind: MoleculeInput.Kind = .text
    ) -> some View {
      MoleculeInput(
        label, id: molId(form.action.rawValue, key.rawValue), text: text,
        kind: kind, error: attempted ? form.errors[key] : nil)
    }

    private var email: Binding<String> {
      Binding(
        get: { form.email },
        set: { value in
          form.email = value
          draft?.setField("email", value)
        })
    }

    @ViewBuilder private var inputs: some View {
      if [.login, .signup, .forgot].contains(form.action) {
        field(.email, t("auth.login.email", defaultValue: "Email"), email, kind: .email)
      }
      if form.action == .profile {
        field(.name, t("settings.name", defaultValue: "Name"), $form.name)
      }
      if form.action == .reset {
        field(
          .token, t("auth.resetPassword.token", defaultValue: "Password reset token"), $form.token,
          kind: .code)
      }
      if form.action == .login {
        field(
          .password, t("auth.login.password", defaultValue: "Password"), $form.password,
          kind: .password)
        if form.needsSecondFactor {
          field(
            .twoFactor, t("settings.twoFactorCode", defaultValue: "Authentication code"),
            $form.twoFactor, kind: .code)
        }
      }
      if form.action == .changePassword {
        field(
          .currentPassword,
          t("settings.changePasswordModal.currentPassword", defaultValue: "Current password"),
          $form.currentPassword, kind: .password)
      }
      if [.signup, .reset, .changePassword].contains(form.action) {
        field(
          .password, t("settings.changePasswordModal.newPassword", defaultValue: "New password"),
          $form.password, kind: .newPassword)
        field(
          .confirmation, t("auth.signup.confirmPassword", defaultValue: "Confirm password"),
          $form.confirmation, kind: .newPassword)
      }
    }

    var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        inputs
        if let failure { MoleculeFeedback(failure, isError: true) }
        if let success { MoleculeFeedback(success, isError: false) }
        MoleculeButton(
          form.title, id: molId(form.action.rawValue, "submit"),
          tone: form.action == .login ? .success : .primary, busy: form.submitting
        ) {
          submit()
        }
      }
      .onAppear {
        if form.email.isEmpty { form.email = draft?.fields["email"] ?? "" }
      }
      .onSubmit { submit() }
      .disabled(form.submitting)
    }

    private func submit() {
      guard !form.submitting else { return }
      attempted = true
      failure = nil
      success = nil
      guard form.begin() else { return }
      let snapshot = form
      Task {
        do {
          let outcome = try await snapshot.perform(using: model)
          attempted = false
          form.finish(success: true)
          switch outcome {
          case .updated: success = t("common.profileSavedPeriod", defaultValue: "Profile saved.")
          case .changed, .reset:
            success = t("auth.resetPassword.passwordUpdated", defaultValue: "Password updated.")
          case .sent:
            success = t(
              "auth.forgotPassword.success",
              defaultValue:
                "If an account with that email exists, a password reset link has been sent.")
          case .authenticated: break
          }
          completion(outcome)
        } catch AuthError.twoFactorRequired {
          attempted = false
          form.finish(success: false, challenge: true)
        } catch {
          form.finish(success: false)
          let fallback = t(
            "ui.form.submitError", defaultValue: "Unable to submit. Please try again.")
          if case AuthError.rejected(_, let key?) = error {
            failure = t(key, defaultValue: fallback)
          } else {
            failure = fallback
          }
          if [.profile, .changePassword].contains(form.action), await model.user == nil {
            expired()
          }
        }
      }
    }
  }

  public struct MoleculeLoginForm: View {
    let model: any AuthProvider
    let signedIn: (User) -> Void

    public init(model: any AuthProvider, signedIn: @escaping (User) -> Void) {
      self.model = model
      self.signedIn = signedIn
    }

    public var body: some View {
      AccountFields(.login, model: model) { result in
        if case .authenticated(let user) = result { signedIn(user) }
      }
    }
  }

  public struct MoleculeSignupForm: View {
    let model: any AuthProvider
    let signedUp: (User) -> Void

    public init(model: any AuthProvider, signedUp: @escaping (User) -> Void) {
      self.model = model
      self.signedUp = signedUp
    }

    public var body: some View {
      AccountFields(.signup, model: model) { result in
        if case .authenticated(let user) = result { signedUp(user) }
      }
    }
  }

  public struct MoleculeForgotPassword: View {
    let model: any AuthProvider
    let sent: () -> Void
    public init(model: any AuthProvider, sent: @escaping () -> Void = {}) {
      self.model = model
      self.sent = sent
    }

    public var body: some View {
      AccountFields(.forgot, model: model) { _ in sent() }
    }
  }

  public struct MoleculeResetPassword: View {
    let model: any AuthProvider
    let token: String
    let reset: () -> Void
    public init(model: any AuthProvider, token: String = "", reset: @escaping () -> Void = {}) {
      self.model = model
      self.token = token
      self.reset = reset
    }

    public var body: some View {
      AccountFields(.reset, model: model, token: token) { _ in reset() }
    }
  }

  public struct MoleculeSettingsPanel: View {
    @Environment(\.moleculeTheme) private var theme
    let model: any AuthProvider
    @Binding private var user: User
    let expired: () -> Void

    public init(model: any AuthProvider, user: Binding<User>, expired: @escaping () -> Void) {
      self.model = model
      _user = user
      self.expired = expired
    }

    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        MoleculeCard(t("settings.account", defaultValue: "Account")) {
          if let email = user.email { Text(email) }
          AccountFields(.profile, model: model, name: user.name ?? "", expired: expired) { result in
            if case .updated(let member) = result { user = member }
          }
        }
        MoleculeCard(t("settings.authentication", defaultValue: "Authentication")) {
          AccountFields(.changePassword, model: model, expired: expired) { _ in }
        }
      }
      .id(user.id)
    }
  }

  /// Session-aware native account screen used by the Swift scaffold.
  public struct MoleculeAccountView: View {
    private enum Screen { case restoring, login, signup, forgot, reset }
    @Environment(\.moleculeTheme) private var theme
    @State private var draft: AuthFormState
    @State private var screen: Screen = .restoring
    @State private var user: User?
    @State private var failure: String?
    @State private var signingOut = false
    let model: any AuthProvider

    public init(model: any AuthProvider, draft: AuthFormState? = nil) {
      self.model = model
      _draft = State(initialValue: draft ?? AuthFormState())
    }

    public var body: some View {
      ScrollView {
        VStack(alignment: .leading, spacing: theme.spacing) {
          if draft.persistenceFailed {
            MoleculeFeedback(
              t("auth.draft.error", defaultValue: "Could not save your email for the next screen."),
              isError: true)
          }
          if let failure { MoleculeFeedback(failure, isError: true) }
          if let member = Binding($user) {
            MoleculeAppHeader(
              member.wrappedValue.name ?? t("settings.account", defaultValue: "Account")
            ) {
              MoleculeButton(
                t("settings.logOut", defaultValue: "Sign out"), id: "account-logout",
                variant: .outline, busy: signingOut
              ) { signOut() }
            }
            MoleculeSettingsPanel(model: model, user: member) { showLogin() }
          } else {
            publicScreen
          }
        }
        .padding(theme.spacing)
        .disabled(signingOut)
      }
      .background(theme.color("background"))
      .environment(draft)
      .task { if screen == .restoring { await restore() } }
    }

    @ViewBuilder private var publicScreen: some View {
      switch screen {
      case .restoring: ProgressView(t("ui.spinner.loading", defaultValue: "Loading"))
      case .login:
        MoleculeCard(t("auth.login.signInTitle", defaultValue: "Welcome back")) {
          MoleculeLoginForm(model: model) { signedIn($0) }
          MoleculeButton(
            t("auth.signup.signUp", defaultValue: "Sign up"), id: "login-signup", variant: .outline
          ) { screen = .signup }
          MoleculeButton(
            t("auth.login.forgotPassword", defaultValue: "Forgot password?"), id: "login-forgot",
            variant: .link
          ) { screen = .forgot }
        }
      case .signup:
        MoleculeCard(t("auth.signup.createYourAccount", defaultValue: "Create your account")) {
          MoleculeSignupForm(model: model) { signedIn($0) }
          back
        }
      case .forgot:
        MoleculeCard(t("auth.resetPassword.accountRecovery", defaultValue: "Account recovery")) {
          MoleculeForgotPassword(model: model)
          MoleculeButton(
            t("auth.resetPassword.button", defaultValue: "Reset password"), id: "forgot-reset",
            variant: .outline
          ) { screen = .reset }
          back
        }
      case .reset:
        MoleculeCard(t("auth.resetPassword.title", defaultValue: "Reset your password")) {
          MoleculeResetPassword(model: model) { showLogin() }
          back
        }
      }
    }

    private var back: some View {
      MoleculeButton(
        t("auth.backToSignIn", defaultValue: "Back to sign in"), id: "account-back", variant: .link
      ) { showLogin() }
    }

    private func signedIn(_ member: User) {
      failure = nil
      draft.clear()
      user = member
    }

    private func showLogin() {
      user = nil
      screen = .login
    }

    private func restore() async {
      do { user = try await model.restore() } catch {
        failure = t("auth.error.requestFailed", defaultValue: "Request failed")
      }
      if user == nil { await draft.hydrate() } else { draft.clear() }
      screen = .login
    }

    private func signOut() {
      guard !signingOut else { return }
      signingOut = true
      Task {
        defer { signingOut = false }
        do {
          try await model.signOut()
          showLogin()
        } catch {
          if await model.user == nil { showLogin() }
          failure = t("auth.error.requestFailed", defaultValue: "Request failed")
        }
      }
    }
  }
#endif
