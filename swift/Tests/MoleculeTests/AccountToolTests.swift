import MoleculeFeatures
import XCTest

final class AccountToolTests: XCTestCase {
  func testPasswordGenerator() {
    var policy = PasswordPolicy(length: -1)
    XCTAssertEqual(policy.generate().count, 8)
    policy.length = 100
    XCTAssertEqual(policy.length, 64)
    policy.symbols = false
    policy.lowercase = false
    policy.uppercase = false
    policy.noSimilar = true
    XCTAssertEqual(policy.alphabet, "23456789")
    let generated = policy.generate()
    XCTAssertEqual(generated.count, 64)
    XCTAssertTrue(generated.allSatisfy { policy.alphabet.contains($0) })
    policy.digits = false
    policy.noAmbiguous = true
    XCTAssertEqual(policy.alphabet, "abcdefghijkmnpqrstuvwxyz23456789")
    policy.symbols = true
    XCTAssertEqual(policy.alphabet, "!@#$%^&*()-_=+[]{};:,.<>/?")
  }

  func testPasswordStrengthMeter() {
    XCTAssertEqual(PasswordAssessment("").score, 0)
    XCTAssertEqual(PasswordAssessment("abc!4").score, 0)
    XCTAssertEqual(PasswordAssessment("abcdef").score, 1)
    XCTAssertEqual(PasswordAssessment("abcdefgh").score, 2)
    XCTAssertEqual(PasswordAssessment("abcdefghijklm").score, 3)
    let strong = PasswordAssessment("Rz!n38?YhF#8e")
    XCTAssertEqual(strong.passed, Set(PasswordAssessment.Rule.allCases))
    XCTAssertEqual(strong.score, 4)
    XCTAssertEqual(strong.entropyBits, 13 * log2(94.0), accuracy: 0.0001)
    XCTAssertEqual(PasswordAssessment("paSSw0rd").score, 0)
    let fragment = PasswordAssessment("Dx!2QQWeR8&8Z")
    XCTAssertEqual(fragment.score, 1)
    XCTAssertFalse(fragment.passed.contains(.noCommon))
  }

  func testSecretRow() {
    var secret = SecretEntry(id: "first", key: "Example", value: "short")
    XCTAssertEqual(secret.display(mask: "*"), "********")
    XCTAssertEqual(secret.display(revealed: true), "short")
    secret.daysUntilRotation = 0
    XCTAssertFalse(secret.expired)
    secret.daysUntilRotation = -1
    XCTAssertTrue(secret.expired)
    let long = SecretEntry(id: "second", key: "Other", value: String(repeating: "x", count: 40))
    XCTAssertEqual(long.display(), String(repeating: "•", count: 24))
  }

  func testDangerZone() {
    var intent = DestructiveAction()
    XCTAssertFalse(intent.confirm())
    intent.request()
    intent.cancel()
    XCTAssertFalse(intent.confirm())
    intent.request()
    intent.loading = true
    intent.loading = false
    XCTAssertFalse(intent.confirm())
    intent.disabled = true
    intent.request()
    XCTAssertFalse(intent.pending)
    intent.disabled = false
    intent.request()
    XCTAssertTrue(intent.confirm())
    XCTAssertFalse(intent.confirm())
  }

  func testSettingsActionsBar() {
    var save = SettingsSaveState()
    save.disabled = true
    XCTAssertFalse(save.begin())
    save.disabled = false
    XCTAssertTrue(save.begin())
    XCTAssertFalse(save.begin())
    let date = Date()
    save.finish(at: date)
    XCTAssertEqual(save.savedAt, date)
    XCTAssertTrue(save.begin())
    save.finish(error: "Offline")
    XCTAssertEqual(save.error, "Offline")
    XCTAssertEqual(save.savedAt, date)
    XCTAssertTrue(save.begin())
    XCTAssertNil(save.error)
  }

  func testSettingsContainer() {
    var menu = SettingsNavigation(
      [
        .init(id: "a", label: "Account"), .init(id: "b", label: "Billing"),
        .init(id: "a", label: "Duplicate"),
      ], activeID: "unknown")
    XCTAssertEqual(menu.items.map(\.id), ["a", "b"])
    XCTAssertEqual(menu.activeID, "a")
    XCTAssertTrue(menu.select("b"))
    XCTAssertFalse(menu.select("unknown"))
    XCTAssertEqual(menu.activeID, "b")
    XCTAssertNil(SettingsNavigation([]).activeID)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension AccountToolTests {
    @MainActor func testAppleAccountViews() {
      _ = MoleculePasswordGenerator().body
      _ = MoleculePasswordStrengthMeter(password: "sample", showChecklist: true).body
      _ = MoleculeSecretRow(SecretEntry(id: "a", key: "Example", value: "sample")).body
      _ =
        MoleculeDangerZone(
          "Account", description: "Close account", actionLabel: "Close", action: {}
        ).body
      _ = MoleculeSettingsActionsBar(onSave: {}).body
      let menu = SettingsNavigation([.init(id: "a", label: "Account")])
      _ =
        MoleculeSettingsContainer(menu: .constant(menu)) { id in
          MoleculeSettingsSection(id) { Text(verbatim: id) }
        }.body
    }
  }
#endif
