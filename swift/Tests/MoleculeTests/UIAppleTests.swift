#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import MoleculeAuth
  import MoleculeCore
  import MoleculeUI
  import SwiftUI
  import XCTest

  final class UIAppleTests: XCTestCase {
    @MainActor func testEnvironmentFollowsSchemeAndExplicitSelection() async {
      var values = EnvironmentValues()
      values.colorScheme = .light
      XCTAssertEqual(values.moleculeTheme, MoleculeTheme())
      values.colorScheme = .dark
      XCTAssertEqual(values.moleculeTheme, .dark)
      values.moleculeTheme = .glass
      XCTAssertEqual(values.moleculeTheme, .glass)
      XCTAssertNotEqual(
        values.moleculeTheme.color("background"), MoleculeTheme.dark.color("background"))
    }

    @MainActor func testNativeControlsAndAccountFormsLayOut() async throws {
      _ = NSApplication.shared
      let model = AuthViewModel(
        baseURL: try XCTUnwrap(URL(string: "https://example.org/api")), storage: MemoryStorage())
      let member = User(id: "member", name: "Ada")
      let controls = [
        AnyView(MoleculeButton("Save", id: "save") {}),
        AnyView(MoleculeInput("Label", id: "label", text: .constant("Ada"))),
        AnyView(MoleculeCard("Details") { Text("Ada") }),
        AnyView(MoleculeModal("Settings") { Text("Account") }),
        AnyView(MoleculeToast("Saved") {}),
        AnyView(MoleculeFeedback("Save failed", isError: true)),
        AnyView(MoleculeFeedback("Saved", isError: false)),
        AnyView(
          MoleculeTable(
            id: "members", rows: [member], columns: [MoleculeColumn<User>("ID", value: { $0.id })])),
        AnyView(
          MoleculeTabs(id: "pages", options: ["a", "b"], selection: .constant("a"), title: { $0 }) {
            Text($0)
          }),
        AnyView(
          MoleculeSelect(
            "Page", id: "page", options: ["a", "b"], selection: .constant("a"), title: { $0 })),
        AnyView(MoleculeAppHeader("Home") { Text("Ada") }),
        AnyView(MoleculeUserMenu(name: "Ada", settings: {}, signOut: {})),
        AnyView(MoleculeSettingsPanel(model: model, user: .constant(member), expired: {})),
        AnyView(MoleculeLoginForm(model: model) { _ in }),
        AnyView(MoleculeSignupForm(model: model) { _ in }),
        AnyView(MoleculeForgotPassword(model: model)),
        AnyView(MoleculeResetPassword(model: model)),
        AnyView(MoleculeAccountView(model: model)),
      ]
      for (index, control) in controls.enumerated() {
        let host = NSHostingView(rootView: control.moleculeTheme(light: .glass, dark: .dark))
        let size = host.fittingSize
        XCTAssertTrue(
          size.width.isFinite && size.height.isFinite, "Invalid native layout at index \(index)")
        XCTAssertGreaterThan(size.width + size.height, 0, "Empty layout at index \(index)")
      }
    }
  }
#endif
