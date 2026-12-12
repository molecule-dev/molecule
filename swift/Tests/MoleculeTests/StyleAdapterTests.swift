import Foundation
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class StyleAdapterTests: XCTestCase {
  @MainActor private final class Log {
    var values = [String]()
    var fields = [NativeForm.Entry]()
    weak var form: NativeForm?
    var fail = true
  }

  func testStyling() async throws {
    var rules = StyleRules()
    XCTAssertEqual(
      rules.cn(
        "root", false, nil, ["a", "b"], ["skip": false, "on": true, "absent": nil], 0, 1.5),
      "root a b on 0 1.5")
    XCTAssertEqual(StyleRules.camelToKebab("inputBackground2XL"), "input-background2-xl")
    XCTAssertEqual(rules.cn(false, nil, true, ""), "")
    let recipe = StyleRules.Recipe(
      "base",
      variants: [
        .init("tone", ["quiet": "muted", "loud": "bright"]), .init("size", ["lg": "large"]),
      ], defaults: ["tone": "quiet", "size": "lg"],
      compounds: [.init(["tone": "quiet", "size": "lg"], "emphasis")])
    let variants = rules.cva(recipe)
    XCTAssertEqual(variants(nil), "base muted large")
    XCTAssertEqual(variants([:]), "base muted large emphasis")
    XCTAssertEqual(variants(["tone": "loud", "class": "custom"]), "base bright large custom")
    var classes: Set<String> = ["existing"]
    rules.applyMode("dark", to: &classes)
    XCTAssertEqual(classes, ["existing"])
    rules.classMerger = { $0.uppercased() }
    rules.modeMarker = { $0.insert($1) }
    let registry = BondRegistry()
    await registry.bond(StyleRules.bond, rules)
    let installed = try await registry.require(StyleRules.bond)
    XCTAssertEqual(installed.cn("custom"), "CUSTOM")
    installed.applyMode("dark", to: &classes)
    XCTAssertEqual(classes, ["existing", "dark"])
    let theme = MoleculeTheme()
    let vars = StyleRules.themeToCSS(theme)
    XCTAssertEqual(vars["--color-background-secondary"], theme.colors["backgroundSecondary"])
    XCTAssertEqual(vars["--spacing-xxl"], "48px")
    XCTAssertEqual(vars["--radius-none"], "0")
    XCTAssertEqual(vars["--font-size-base"], "1rem")
    XCTAssertEqual(vars["--shadow-lg"], theme.shadows["lg"])
  }

  func testStylingTailwind() {
    XCTAssertEqual(TailwindStyles.merge("px-3 py-1 p-4 hover:px-1 hover:px-2"), "p-4 hover:px-2")
    XCTAssertEqual(
      TailwindStyles.merge("p-2 px-4 py-8 text-sm text-error text-lg"),
      "p-2 px-4 py-8 text-error text-lg")
    XCTAssertEqual(
      TailwindStyles.merge("bg-primary dark:bg-error !bg-warning bg-secondary"),
      "dark:bg-error !bg-warning bg-secondary")
    XCTAssertEqual(TailwindStyles.show("tablet"), "hidden tablet:block")
    XCTAssertEqual(TailwindStyles.hide("laptop"), "block laptop:hidden")
    XCTAssertEqual(
      TailwindStyles.state(.groupHover, "text-primary", "underline"),
      "group-hover:text-primary group-hover:underline")
    XCTAssertEqual(
      TailwindStyles.responsive(nil, "w-4", false, "w-8", "lg:w-full"), "w-8 lg:w-full")
    var classes: Set<String> = ["app", "light"]
    TailwindStyles.rules.applyMode("dark", to: &classes)
    XCTAssertEqual(classes, ["app", "dark"])
    TailwindStyles.rules.applyMode("system", to: &classes)
    XCTAssertEqual(classes, ["app"])
    XCTAssertTrue(TailwindStyles.buttonClasses(nil).hasSuffix("h-10 px-4 text-base"))
    XCTAssertTrue(
      TailwindStyles.buttonClasses(["variant": "danger", "size": "sm"]).contains(
        "bg-error text-white hover:bg-error/90 focus:ring-error h-8 px-3 text-sm"))
    XCTAssertTrue(
      TailwindStyles.inputClasses(["variant": "success"]).contains(
        "border-success focus:border-success focus:ring-success/20"))
    XCTAssertEqual(
      TailwindStyles.cardClasses(["variant": "elevated", "padding": "none"]),
      "rounded-lg border bg-surface border-transparent shadow-lg p-0")
    XCTAssertTrue(
      TailwindStyles.badgeClasses(["variant": "primary", "size": "lg"]).hasSuffix(
        "bg-primary/10 text-primary px-3 py-1 text-base"))
    let theme = MoleculeTheme.dark
    let config = TailwindStyles.themeToTailwind(theme)
    XCTAssertEqual(config.colors["foreground"]?["DEFAULT"], theme.colors["text"])
    XCTAssertEqual(config.colors["border"]?["focus"], theme.colors["borderFocus"])
    XCTAssertEqual(config.spacing["3xl"], "64px")
    XCTAssertEqual(config.transitionDuration["DEFAULT"], "250ms")
    XCTAssertEqual(config.borderRadius["DEFAULT"], "8px")
    XCTAssertEqual(config.boxShadow["DEFAULT"], theme.shadows["md"])
    XCTAssertEqual(config.fontWeight["semibold"], "600")
  }

  func testTailwindUI() throws {
    typealias Ink = TailwindPalette.Color
    XCTAssertEqual(try Ink(parsing: "#1af").channels, [17, 170, 255])
    XCTAssertEqual(try Ink(parsing: "#ff000080").alpha, 128.0 / 255, accuracy: 1e-10)
    XCTAssertEqual(try Ink(parsing: "hsl(120, 100%, 50%)").channels, [0, 255, 0])
    XCTAssertEqual(try Ink(parsing: "rgb(100% 0% 50% / 25%)").css, "rgba(255, 0, 128, 0.25)")
    XCTAssertEqual(
      try Ink(parsing: "transparent").mix(Ink(255, 0, 0), percent: 50).css, "rgba(255, 0, 0, 0.5)")
    XCTAssertThrowsError(try Ink(parsing: "not-a-color"))
    XCTAssertThrowsError(try TailwindPalette(colors: ["primary": "invalid"]))
    for theme in [MoleculeTheme(), .dark, .glass, .glassDark] {
      let palette = try TailwindPalette(theme)
      XCTAssertEqual(palette.colors.count, 90)
      XCTAssertEqual(palette.variables.count, 180)
      XCTAssertEqual(
        palette.colors["primary"], try Ink(parsing: XCTUnwrap(theme.colors["primary"])))
    }
    // Reference values produced by themeVariables(lightTheme.colors).
    let vars = try TailwindPalette(MoleculeTheme()).variables
    XCTAssertEqual(vars["--color-primary-rgb"], "0 102 204")
    XCTAssertEqual(vars["--color-surface-container"], "rgb(232, 232, 232)")
    XCTAssertEqual(vars["--color-on-primary"], "rgb(255, 255, 255)")
    XCTAssertEqual(vars["--color-tertiary"], "rgb(68, 77, 165)")
    XCTAssertEqual(vars["--color-primary-hover"], "rgb(0, 87, 173)")
    XCTAssertEqual(vars["--color-overlay"], "rgba(0, 0, 0, 0.5)")
    XCTAssertEqual(vars["--color-on-warning-container"], "rgb(66, 50, 20)")
    let custom = try TailwindPalette(colors: ["primary": "#ff0000"])
    XCTAssertEqual(custom.colors["primary-hover"]?.css, "rgb(217, 0, 0)")
  }

  @MainActor func testNativewindTheme() async throws {
    let storage = MemoryStorage()
    let log = Log()
    let model = NativeThemeController(systemDefault: true, persistKey: "theme", storage: storage)
    let id = model.subscribe { log.values.append($0.name) }
    model.appearanceChanged(isDark: true)
    XCTAssertTrue(model.theme.isDark)
    XCTAssertTrue(model.followSystem)
    XCTAssertEqual(model.serverTheme.name, "light")
    try await storage.set("light", for: "theme")
    await model.restore()
    XCTAssertEqual(model.current.name, "light")
    XCTAssertTrue(model.ready)
    XCTAssertFalse(model.followSystem)
    model.appearanceChanged(isDark: true)
    XCTAssertEqual(model.current.name, "light")
    await model.toggleMode()
    let choice = try await storage.get("theme", as: String.self)
    XCTAssertEqual(choice, "dark")
    XCTAssertEqual(log.values, ["dark", "light", "dark"])
    model.unsubscribe(id)
    await model.setTheme("unknown")
    XCTAssertEqual(model.current.name, "dark")
    var theme = MoleculeTheme()
    theme.colors["primary"] = "#010203"
    await model.setTheme(.init("custom", theme))
    XCTAssertEqual(log.values.count, 3)
    let vars = try model.variables()
    XCTAssertEqual(vars.count, 180)
    XCTAssertEqual(vars["--color-primary-rgb"]?.light, "1 2 3")
    XCTAssertEqual(
      vars["--color-primary-rgb"]?.dark, try TailwindPalette(.dark).variables["--color-primary-rgb"]
    )
    let fallback = NativeThemeController(
      systemDefault: true, systemDark: true, persistKey: "theme", storage: storage)
    await fallback.restore()
    XCTAssertTrue(fallback.followSystem)
    XCTAssertEqual(fallback.current.name, "dark")
  }

  func testNativewindUI() throws {
    typealias Map = NativeClassMap
    XCTAssertEqual(
      Map.forDevice(
        "group space-y-3 peer-checked:text-error before:bg-primary divide-x border border-solid font-inherit"
      ), "gap-y-3 border border-solid border-foreground")
    XCTAssertEqual(
      Map.forDevice(
        "md:space-x-2 space-y-reverse -space-x-1 border-2 border-primary [&_tr:last-child]:border-b-0"
      ), "md:gap-x-2 border-2 border-primary [&_tr:last-child]:border-b-0")
    XCTAssertEqual(Map.position("sticky"), "relative")
    XCTAssertEqual(Map.position("fixed"), "absolute")
    XCTAssertEqual(Map.modal(size: "full"), "w-full h-full bg-surface")
    XCTAssertEqual(
      Map.toastContainer(position: "bottom-left"),
      "absolute z-50 w-full flex-col-reverse p-4 bottom-0 left-0")
    let split = Map.splitForNative(
      "grid grid-cols-2 md:grid-cols-[1fr_2fr] grid-rows-3 col-span-full gap-3 md:gap-x-6 text-sm md:text-lg font-semibold data-[state=open]:text-primary data-[disabled]:opacity-50 [&_tr:last-child]:border-b-0 line-clamp-2 w-full",
      inheritedText: "font-light text-warning italic", data: ["state": "open"])
    XCTAssertEqual(split.display, "grid")
    XCTAssertEqual(split.gridColumns, ["": "2", "md": "1fr 2fr"])
    XCTAssertEqual(split.gridRows, ["": "3"])
    XCTAssertEqual(split.span, ["": "full"])
    XCTAssertEqual(split.resolved(split.columnGap, width: 500), 12)
    XCTAssertEqual(split.resolved(split.columnGap, width: 800), 24)
    XCTAssertEqual(split.resolved(split.rowGap, width: 800), 12)
    XCTAssertEqual(split.descendants, ["tr:last-child": "!border-b-0"])
    XCTAssertEqual(split.text, "italic text-sm md:text-lg font-semibold !text-primary")
    XCTAssertEqual(split.lines, 2)
    XCTAssertEqual(split.weight, 600)
    XCTAssertEqual(split.lineHeight, ["": 20, "md": 28])
    XCTAssertFalse(split.view.contains("opacity-50"))
    XCTAssertTrue(split.sizedWidth)
    XCTAssertFalse(split.sizedHeight)
    let inline = Map.splitForNative(
      "absolute inline-flex text-[24px] truncate", inheritedText: "text-base")
    XCTAssertEqual(inline.display, "flex")
    XCTAssertEqual(inline.view, "absolute flex flex-row")
    XCTAssertEqual(inline.text, "leading-[1.5] text-[24px]")
    XCTAssertEqual(inline.lineHeight[""], 36)
    XCTAssertEqual(inline.lines, 1)
    let style = try Map.resolve(
      "p-2 px-4 md:pt-8 bg-primary/10 dark:bg-error disabled:opacity-50 text-sm text-primary border rounded-lg",
      theme: MoleculeTheme(), width: 800, states: ["disabled"])
    XCTAssertEqual(style.top, 32)
    XCTAssertEqual(style.bottom, 8)
    XCTAssertEqual(style.leading, 16)
    XCTAssertEqual(style.fontSize, 14)
    XCTAssertEqual(style.opacity, 0.5)
    XCTAssertEqual(style.background?.alpha, 0.1)
    XCTAssertEqual(style.foreground?.css, "rgb(0, 102, 204)")
    XCTAssertEqual(style.borderWidth, 1)
    XCTAssertEqual(style.radius, 12)
    XCTAssertEqual(
      Map.webPalette("--color-test-100: oklch(100% 0 0); --color-black: #000;"),
      ["test-100": "#ffffff", "black": "#000"])
  }

  func testTailwindGlass() {
    let expected: [GlassClassMap: String] = [
      .modal: "2xl", .drawer: "2xl", .actionSheet: "2xl", .card: "xl", .toast: "xl",
      .headerBar: "xl", .dropdownContent: "xl", .tabsList: "lg", .tooltip: "lg",
      .dialogOverlay: "md",
    ]
    XCTAssertEqual(Set(GlassClassMap.allCases), Set(expected.keys))
    for (surface, level) in expected {
      let css = surface.classes("bg-surface backdrop-blur-sm")
      let suffix =
        surface == .dialogOverlay
        ? "" : surface == .headerBar ? " backdrop-saturate-[1.8]" : " backdrop-saturate-150"
      XCTAssertEqual(css, "bg-surface backdrop-blur-" + level + suffix)
      XCTAssertEqual(
        surface.saturation, surface == .dialogOverlay ? 1 : surface == .headerBar ? 1.8 : 1.5)
    }
  }

  func testSharedKit() {
    let items: [SharedKit.Option] = [
      .init("a", label: "One"), .init("b", label: "Two"), .init("c", label: "Off", disabled: true),
    ]
    var accordion = SharedKit.Accordion(items, expanded: ["a"], collapsible: false)
    accordion.toggle("a")
    XCTAssertEqual(accordion.expanded, ["a"])
    accordion.toggle("b")
    XCTAssertEqual(accordion.expanded, ["b"])
    accordion.multiple = true
    accordion.toggle("a")
    accordion.toggle("c")
    XCTAssertEqual(accordion.expanded, ["b", "a"])
    accordion.toggle("b")
    XCTAssertEqual(accordion.expanded, ["a"])
    accordion.disabled = true
    accordion.toggle("b")
    XCTAssertEqual(accordion.expanded, ["a"])
    XCTAssertEqual(SharedKit.choose("c", from: items, current: "a"), "a")
    XCTAssertEqual(SharedKit.choose("b", from: items, current: nil), "b")
    XCTAssertEqual(SharedKit.initials("  Grace Brewster Hopper  "), "GH")
    XCTAssertEqual(SharedKit.initials("alex-r@example.test"), "AR")
    XCTAssertEqual(SharedKit.initials("@example.test"), "?")
    XCTAssertEqual(
      SharedKit.pagination(current: 5, total: 10),
      [.number(1), .ellipsis, .number(4), .number(5), .number(6), .ellipsis, .number(10)])
    XCTAssertEqual(
      SharedKit.pagination(current: 1, total: 2, boundaries: 2), [.number(1), .number(2)])
    XCTAssertTrue(SharedKit.pagination(current: 0, total: 0).isEmpty)
    XCTAssertEqual(SharedKit.progress(36, maximum: 48), 0.75)
    XCTAssertEqual(SharedKit.progress(50, maximum: 0), 0)
    XCTAssertEqual(SharedKit.progress(90, maximum: 20), 1)
  }

  @MainActor func testFrameworkUI() async {
    let log = Log()
    let form = NativeForm(
      [.init("tag", "one"), .init("tag", "two")],
      onFormSubmit: { values in
        XCTAssertTrue(log.form?.disabled == true)
        log.values.append(values["tag"] ?? "")
        if log.fail {
          throw NativeForm.Rejection(
            Data(#"{"response":{"data":{"errors":{"email":["is invalid","is required"]}}}}"#.utf8))
        }
      }, onSubmit: { log.fields = $0 })
    log.form = form
    let first = await form.submit()
    XCTAssertFalse(first)
    XCTAssertFalse(form.pending)
    XCTAssertEqual(log.values, ["two"])
    XCTAssertEqual(log.fields.map(\.value), ["one", "two"])
    XCTAssertEqual(form.messages, ["email is invalid", "email is required"])
    form.set("tag", "three")
    log.fail = false
    let second = await form.submit()
    XCTAssertTrue(second)
    XCTAssertTrue(form.messages.isEmpty)
    XCTAssertEqual(log.fields.map(\.value), ["one", "three"])
    XCTAssertEqual(log.values, ["two", "three"])
    form.submitting = true
    let ignored = await form.submit()
    XCTAssertFalse(ignored)
    XCTAssertEqual(log.values.count, 2)
    func messages(_ value: String) -> [String] {
      NativeForm.errorMessages(Data(value.utf8), fallback: "Fallback")
    }
    XCTAssertEqual(messages(#"{"body":{"errors":["one",false," ","two"]}}"#), ["one", "two"])
    XCTAssertEqual(messages(#"{"data":{"error":"No access"}}"#), ["No access"])
    XCTAssertEqual(messages(#"{"message":"Generic error"}"#), ["Generic error"])
    XCTAssertEqual(
      messages(#"{"response":{"data":{}},"message":"Network internals"}"#), ["Fallback"])
    XCTAssertEqual(messages("invalid JSON"), ["Fallback"])
    let stale = NativeForm(onFormSubmit: { _ in
      log.form?.invalidate()
      throw NativeForm.Rejection(Data(#"{"message":"obsolete"}"#.utf8))
    })
    log.form = stale
    let outdated = await stale.submit()
    XCTAssertFalse(outdated)
    XCTAssertTrue(stale.messages.isEmpty)
    XCTAssertFalse(stale.pending)
  }

  #if canImport(SwiftUI)
    @MainActor func testAppleStyleAdapters() async {
      let form = NativeForm()
      let items: [SharedKit.Option] = [.init("one", label: "First")]
      _ =
        MoleculeForm(form) {
          MoleculeFormField("Memo") { MoleculeTextarea("Memo", text: form.binding("memo")) }
        }.body
      _ = MoleculeAccordion(.constant(SharedKit.Accordion(items))) { Text($0.label) }.body
      _ = MoleculeRadioGroup("Choose", options: items, value: .constant(nil)).body
      _ = MoleculeAvatar("Example User").body
      _ = MoleculeAlert("Saved", status: .success).body
      _ = MoleculeCheckbox("Accept", isOn: .constant(false)).body
      _ = MoleculeSwitch("Enable", isOn: .constant(true)).body
      _ = MoleculePagination(.constant(5), total: 10).body
      _ = MoleculeSpinner().body
      _ = MoleculeBadge("Updated").body
      _ = MoleculeSkeleton().body
      _ = MoleculeProgress("Uploading", value: 5).body
      _ = MoleculeFileField("Open", urls: .constant([])).body
      _ = MoleculeContainer {
        MoleculeGrid(columns: 2) {
          MoleculeFlex {
            MoleculeSpacer()
            MoleculeSeparator()
          }
          MoleculeTooltip("Details") { MoleculeDropdown("Menu") { Button("OK") {} } }
        }
      }.moleculeClasses("p-4 rounded-lg").moleculeGlass(.card).moleculeTheme(
        NativeThemeController())
    }
  #endif
}
