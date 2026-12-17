import Foundation
import MoleculeCore
import Observation

public struct IDEProjectPreferences: Sendable, Equatable {
  public typealias Mode = IDEModelPicker.Mode
  public let chatModel, effortLevel: String?
  public let models: [Mode: String]
  public let effortByMode: [Mode: String]?
  public let modelRegions: [String: String]?
  public let maxToolLoops: Double?
  public let autoFix, autoApproveCommands: Bool?
  public init(_ fields: [String: AssistantValue]) {
    func flag(_ key: String) -> Bool? {
      if case .flag(let value) = fields[key] { return value }
      return nil
    }
    chatModel = fields["chatModel"]?.string
    var selected: [Mode: String] = [:]
    for mode in Mode.allCases { selected[mode] = fields[mode.rawValue + "Model"]?.string }
    models = selected
    effortLevel = fields["effortLevel"]?.string.flatMap { $0.isEmpty ? nil : $0 }
    if case .object(let map) = fields["effortByMode"] {
      var efforts: [Mode: String] = [:]
      for mode in [Mode.plan, .execute] {
        if let value = map[mode.rawValue]?.string, !value.isEmpty { efforts[mode] = value }
      }
      effortByMode = efforts
    } else {
      effortByMode = nil
    }
    if case .object(let regions) = fields["modelRegions"] {
      modelRegions = regions.compactMapValues { value in
        guard let region = value.string, ["us", "cn", "eu"].contains(region) else { return nil }
        return region
      }
    } else {
      modelRegions = nil
    }
    if case .number(let loops) = fields["maxToolLoops"], loops.isFinite {
      maxToolLoops = loops
    } else {
      maxToolLoops = nil
    }
    autoFix = flag("autoFix")
    autoApproveCommands = flag("autoApproveCommands")
  }
  public struct Row: Sendable, Identifiable {
    public let setting: IDEPanelState.Setting
    public let value: String
    public var id: String { setting.id }
  }
  public static func rows(_ values: [String: String]) -> [Row] {
    IDEPanelState.settings.map { Row(setting: $0, value: values[$0.id] ?? "") }
  }
  /// Restore known model choices only. Never grant permissions based on metadata.
  @MainActor public func restore(_ controls: IDEModelControls) {
    guard var picker = controls.workbench.models else { return }
    if let chatModel { picker.legacy = chatModel }
    for (mode, id) in models where picker.lock(id, mode: mode) == nil { picker.selected[mode] = id }
    controls.workbench.models = picker
    guard !controls.workbench.workspace.readOnly else { return }
    let notify = controls.onSelection
    controls.onSelection = { _ in }
    defer { controls.onSelection = notify }
    for (id, region) in modelRegions ?? [:] { try? controls.setRegion(region, for: id) }
    for mode in [Mode.plan, .execute] {
      guard let model = controls.model(mode), let preferred = effortByMode?[mode] ?? effortLevel,
        let canonical = model.effort(preferred)
      else { continue }
      try? controls.setEffort(canonical, for: mode)
    }
  }
}

public struct IDESounds: Sendable, Equatable {
  public typealias Mode = IDEWorkbench.Sound
  public enum Event: String, CaseIterable, Sendable {
    case message, done, error
    case toolResult = "tool_result"
    case fileDiff = "file_diff"
    case commitSuggestion = "commit_suggestion"
    case mode
    case loopLimit = "loop_limit_reached"
    case verification = "verification_result"
    case previewError = "preview_error"
    public var label: String { t("ide.chat.soundEvent." + rawValue) }
    public func description(agent: String) -> String {
      t("ide.chat.soundEventDesc." + rawValue, values: ["agentName": agent])
    }
    fileprivate var standard: Mode {
      switch self {
      case .message: .always
      case .toolResult, .fileDiff, .commitSuggestion: .off
      default: .whenNotFocused
      }
    }
  }
  public static let key = "molecule.ide.sounds"
  public private(set) var settings: [String: Mode]
  public init(_ data: Data? = nil) {
    settings = Dictionary(uniqueKeysWithValues: Event.allCases.map { ($0.rawValue, $0.standard) })
    if let data, let values = try? JSONDecoder().decode([String: AssistantValue].self, from: data) {
      merge(values)
    }
  }
  public mutating func merge(_ fields: [String: AssistantValue]) {
    for event in Event.allCases {
      if let raw = fields[event.rawValue]?.string, let mode = Mode(rawValue: raw) {
        settings[event.rawValue] = mode
      }
    }
  }
  public subscript(_ event: Event) -> Mode { settings[event.rawValue] ?? event.standard }
  public var enabled: Int { settings.values.filter { $0 != .off }.count }
  public func label(_ event: Event) -> String { t("ide.chat.soundMode." + self[event].rawValue) }
  public mutating func cycle(_ event: Event? = nil) {
    let next: Mode
    switch self[event ?? .message] {
    case .off: next = .whenNotFocused
    case .whenNotFocused: next = .always
    case .always: next = .off
    }
    if let event {
      settings[event.rawValue] = next
    } else {
      for item in Event.allCases { settings[item.rawValue] = next }
    }
  }
  public func plays(_ event: Event, focused: Bool) -> Bool {
    self[event] == .always || (self[event] == .whenNotFocused && !focused)
  }
  public static func restore(_ storage: any Storage) async throws -> Self {
    try await Self(storage.read(key))
  }
  public func save(_ storage: any Storage) async throws {
    try await storage.set(settings, for: Self.key)
  }
  public static func tone(team: Bool) throws -> VoicePCM {
    let peak = team ? 0.08 : 0.15
    let hz = team ? 1320.0 : 660.0
    let samples = (0..<2400).map { i -> Float in
      let gain = peak * pow(0.001 / peak, Double(i) / 2400)
      return Float(sin(2 * Double.pi * hz * Double(i) / 16000) * gain)
    }
    return try VoicePCM(samples)
  }
}

#if canImport(AVFAudio)
  import AVFAudio
  @MainActor public final class IDETonePlayer {
    private var player: AVAudioPlayer?
    public init() {}
    @discardableResult public func play(team: Bool) -> Bool {
      guard let next = try? AVAudioPlayer(data: IDESounds.tone(team: team).wave()) else {
        return false
      }
      player = next
      return next.play()
    }
    public func stop() {
      player?.stop()
      player = nil
    }
  }
#endif

/// Project-scoped script card. The service runs a selected stored script.
/// None of the command text or script body is executed by the Swift process.
@MainActor @Observable public final class IDEScriptShelf {
  public enum Failure: Error, Equatable {
    case invalidProject, invalidName, invalidInput
    case invalidParameter(String)
    case denied, missing, busy
  }
  public struct Draft: Encodable, Equatable, Sendable {
    public var name, description, body: String
    public init(name: String = "", description: String = "", body: String = "") {
      self.name = name
      self.description = description
      self.body = body
    }
    public var payload: Draft {
      .init(
        name: IDEScript.normalized(name),
        description: description.trimmingCharacters(in: .whitespacesAndNewlines),
        body: body.replacing(#/\s+$/#, with: ""))
    }
    public var valid: Bool {
      let saved = payload
      return !saved.name.isEmpty && !saved.body.isEmpty
    }
  }
  public struct Result: Decodable, Equatable, Sendable {
    public let stdout, stderr: String
    public let exitCode: Int
    public init(stdout: String = "", stderr: String = "", exitCode: Int) {
      self.stdout = stdout
      self.stderr = stderr
      self.exitCode = exitCode
    }
    public var output: String {
      [stdout, stderr].map { $0.replacing(#/\s+$/#, with: "") }.filter { !$0.isEmpty }.joined(
        separator: "\n\n")
    }
    public var success: Bool { exitCode == 0 }
  }
  public enum Status: Sendable { case loading, ready, error }
  private struct ListResponse: Decodable { let scripts: [IDEScript]? }
  public let project: String
  public let editable: Bool
  public var draft = Draft()
  public var query = ""
  public private(set) var scripts: [IDEScript] = []
  public private(set) var status: Status = .loading
  public private(set) var running: Set<String> = []
  public private(set) var results: [String: Result] = [:]
  public private(set) var forms: [String: [String: String]] = [:]
  public private(set) var saving = false
  public private(set) var refreshFailedAfterSave = false
  private var ticket = UUID()
  private let client: AxiosHTTPClient
  private let endpoint: String
  private weak var workbench: IDEWorkbench?
  public init(
    project: String, client: AxiosHTTPClient, editable: Bool, workbench: IDEWorkbench? = nil
  ) throws {
    guard project.wholeMatch(of: #/[a-zA-Z0-9_-]+/#) != nil,
      workbench.map({ $0.workspace.projectID == project }) ?? true
    else { throw Failure.invalidProject }
    self.project = project
    self.client = client
    self.editable = editable && workbench?.workspace.readOnly != true
    self.workbench = workbench
    endpoint = "/projects/" + project + "/scripts"
  }
  public var filtered: [IDEScript] {
    let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return scripts.filter {
      text.isEmpty || $0.name.localizedCaseInsensitiveContains(text)
        || $0.description.localizedCaseInsensitiveContains(text)
    }
  }
  @discardableResult public func search(_ command: String) -> Bool {
    let words = command.split(maxSplits: 1, whereSeparator: { $0.isWhitespace })
    guard words.first?.lowercased() == "/scripts" else { return false }
    query =
      words.dropFirst().first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
      ?? ""
    return true
  }
  public func load() async throws {
    let current = UUID()
    ticket = current
    status = .loading
    do {
      let response = try await client.get(endpoint)
      let loaded = try response.decode(ListResponse.self).scripts ?? []
      try Task.checkCancellation()
      guard ticket == current else { return }
      var seen: Set<String> = []
      let rows = loaded.filter { seen.insert($0.id).inserted }
      scripts = rows
      forms = forms.filter { seen.contains($0.key) }
      results = results.filter { seen.contains($0.key) }
      status = .ready
      try await workbench?.loadScripts { _ in rows }
    } catch {
      if ticket == current { status = .error }
      throw error
    }
  }
  public func save() async throws {
    guard editable else { throw Failure.denied }
    guard !saving else { throw Failure.busy }
    guard draft.valid else { throw Failure.invalidInput }
    saving = true
    defer { saving = false }
    let original = draft
    _ = try await client.request(
      .init(
        .post, endpoint, headers: ["Content-Type": "application/json"],
        body: JSONEncoder().encode(original.payload), retry: .disabled))
    if draft == original { draft = Draft() }
    refreshFailedAfterSave = false
    do { try await load() } catch { refreshFailedAfterSave = true }
  }
  private func script(_ id: String) throws -> IDEScript {
    guard editable else { throw Failure.denied }
    guard let item = scripts.first(where: { $0.name == id }) else { throw Failure.missing }
    guard id.wholeMatch(of: #/[a-zA-Z0-9_-]+(?:\.sh)?/#) != nil else { throw Failure.invalidName }
    guard !running.contains(id) else { throw Failure.busy }
    return item
  }
  public func open(_ id: String) throws {
    let target = try script(id)
    if forms[id] == nil {
      var form: [String: String] = [:]
      for item in target.params ?? [] { form[item.name] = item.fallback ?? "" }
      forms[id] = form
    }
  }
  public func set(_ value: String, for key: String, script id: String) throws {
    let target = try script(id)
    guard let parameter = target.params?.first(where: { $0.name == key }),
      value.isEmpty || parameter.options?.contains(value) != false
    else { throw Failure.invalidParameter(key) }
    forms[id, default: [:]][key] = value
  }
  @discardableResult public func submit(_ command: String) async throws -> Result {
    guard let parsed = IDEScript.parse(command),
      let script = IDEScript.find(parsed.name, in: scripts)
    else { throw Failure.missing }
    return try await run(script.id, params: parsed.values)
  }
  @discardableResult public func run(_ id: String, params: [String: String]? = nil) async throws
    -> Result
  {
    let target = try script(id)
    let entered = params ?? forms[id] ?? [:]
    let parameters = target.params ?? []
    if let unknown = entered.keys.sorted().first(where: { key in
      !parameters.contains(where: { $0.name == key })
    }) {
      throw Failure.invalidParameter(unknown)
    }
    if let missing = target.missing(entered).first { throw Failure.invalidParameter(missing) }
    var final: [String: String] = [:]
    for parameter in parameters {
      guard let value = entered[parameter.name] ?? parameter.fallback else { continue }
      guard value.isEmpty || parameter.options?.contains(value) != false else {
        throw Failure.invalidParameter(parameter.name)
      }
      final[parameter.name] = value
    }
    let body = parameters.isEmpty ? nil : try JSONEncoder().encode(["params": final])
    running.insert(id)
    defer { running.remove(id) }
    do {
      let response = try await client.request(
        .init(
          .post, endpoint + "/" + id + "/run", headers: ["Content-Type": "application/json"],
          body: body, retry: .disabled))
      let result = try response.decode(Result.self)
      results[id] = result
      forms[id] = nil
      return result
    } catch {
      results[id] = Result(exitCode: 1)
      throw error
    }
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeIDESounds: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var sounds: IDESounds
    private let agent: String
    public init(_ sounds: Binding<IDESounds>, agent: String) {
      self._sounds = sounds
      self.agent = agent
    }
    public var body: some View {
      List {
        Button(t("ide.chat.sounds.all", defaultValue: "Cycle all")) { sounds.cycle() }
        ForEach(IDESounds.Event.allCases, id: \.self) { event in
          Button {
            sounds.cycle(event)
          } label: {
            VStack(alignment: .leading, spacing: theme.spacing) {
              Text(event.label + " · " + sounds.label(event))
              Text(event.description(agent: agent)).font(theme.captionFont)
            }
          }
        }
      }
    }
  }

  public struct MoleculeIDEScripts: View {
    @Environment(\.moleculeTheme) private var theme
    private let shelf: IDEScriptShelf
    @State private var creating = false
    @State private var error: String?
    public init(_ shelf: IDEScriptShelf) { self.shelf = shelf }
    private func label(_ name: String) -> String { t("ide.chat.scripts." + name) }
    private func execute(_ script: IDEScript) {
      error = nil
      Task {
        do {
          if script.params?.isEmpty == false, shelf.forms[script.name] == nil {
            try shelf.open(script.name)
          } else {
            try await shelf.run(script.name)
          }
        } catch { self.error = label("runError") }
      }
    }
    @ViewBuilder private func field(_ parameter: IDEScript.Parameter, id: String) -> some View {
      let text = Binding<String>(
        get: { shelf.forms[id]?[parameter.name] ?? "" },
        set: { value in try? shelf.set(value, for: parameter.name, script: id) })
      let title = parameter.name + (parameter.required ? " " + label("required") : "")
      if let options = parameter.options {
        Picker(title, selection: text) {
          if !options.contains("") { Text("—").tag("") }
          ForEach(options, id: \.self) { value in Text(value).tag(value) }
        }
      } else {
        TextField(title, text: text)
      }
    }
    private func row(_ script: IDEScript) -> some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(script.name)
        Text(script.description).font(theme.captionFont)
        if shelf.forms[script.name] != nil {
          ForEach(script.params ?? [], id: \.name) { parameter in field(parameter, id: script.name)
          }
        }
        let busy = shelf.running.contains(script.name)
        let needsOptions = script.params?.isEmpty == false && shelf.forms[script.name] == nil
        Button(label(busy ? "running" : needsOptions ? "runWithOptions" : "run")) {
          execute(script)
        }
        .disabled(
          !shelf.editable || busy
            || (!needsOptions && !script.missing(shelf.forms[script.name] ?? [:]).isEmpty))
        if let result = shelf.results[script.name] {
          Text(
            result.success
              ? label("exitOk")
              : t("ide.chat.scripts.exitFail", values: ["code": String(result.exitCode)]))
          Text(result.output.isEmpty ? label("noOutput") : result.output).textSelection(.enabled)
        }
      }
    }
    private var editor: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        TextField(
          label("namePlaceholder"),
          text: Binding(get: { shelf.draft.name }, set: { shelf.draft.name = $0 }))
        TextField(
          label("descriptionPlaceholder"),
          text: Binding(get: { shelf.draft.description }, set: { shelf.draft.description = $0 }))
        TextEditor(text: Binding(get: { shelf.draft.body }, set: { shelf.draft.body = $0 }))
          .accessibilityLabel(label("bodyPlaceholder"))
        Button(label(shelf.saving ? "saving" : "save")) {
          Task {
            do {
              try await shelf.save()
              error = nil
              creating = false
            } catch { self.error = label("saveError") }
          }
        }.disabled(!shelf.draft.valid || shelf.saving)
      }
    }
    public var body: some View {
      List {
        if shelf.editable {
          Button(label(creating ? "cancelNew" : "new")) { creating.toggle() }.disabled(shelf.saving)
          if creating { editor }
        }
        if let error { Text(error).foregroundStyle(theme.color("error")) }
        TextField(
          label("searchPlaceholder"), text: Binding(get: { shelf.query }, set: { shelf.query = $0 })
        )
        switch shelf.status {
        case .loading: ProgressView(label("loading"))
        case .error: Text(label("error"))
        case .ready: ForEach(shelf.filtered) { script in row(script) }
        }
      }.task(id: shelf.project) { try? await shelf.load() }
    }
  }
#endif
