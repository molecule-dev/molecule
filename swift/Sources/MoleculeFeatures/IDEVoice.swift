import Foundation
import MoleculeCore
import Observation

/// Timer and session decisions are separate from recording so lifecycle races
/// can be reproduced without permission prompts or a microphone.
public struct IDEListening: Sendable {
  public enum Phase: Sendable, Equatable { case idle, picking, preparing, listening, waiting }
  public enum Failure: Error, Sendable, Equatable { case denied, unavailable, transcription }
  public enum Result: Sendable, Equatable { case none, start, unavailable }
  public private(set) var phase: Phase = .idle
  public private(set) var intent = false
  public private(set) var disabled = false
  public private(set) var failures = 0
  public private(set) var problem: Failure?
  private var clearAt: Date?
  private var deadline: Date?
  private var began = Date.distantPast
  private var hasResult = false
  private var system = false
  private var interactive = false
  public init() {}
  public mutating func restoreDisabled(_ state: Bool) { if !intent { disabled = state } }
  public mutating func pick() {
    stop()
    phase = .picking
  }
  public mutating func begin(system: Bool, interactive: Bool, at now: Date) -> Result {
    stop()
    problem = nil
    clearAt = nil
    self.system = system
    self.interactive = interactive
    intent = true
    if system && disabled { return giveUp() }
    return start(at: now)
  }
  private mutating func start(at now: Date) -> Result {
    phase = .preparing
    began = now
    hasResult = false
    deadline = system ? now.addingTimeInterval(5) : nil
    return .start
  }
  public mutating func ready() {
    guard intent, phase == .preparing else { return }
    phase = .listening
    deadline = nil
  }
  public mutating func heard() {
    guard intent else { return }
    ready()
    hasResult = true
    failures = 0
  }
  public mutating func stop() {
    intent = false
    failures = 0
    deadline = nil
    phase = .idle
  }
  public mutating func reset() {
    stop()
    problem = nil
    clearAt = nil
  }
  private mutating func giveUp() -> Result {
    stop()
    if system { disabled = true }
    if interactive { phase = .picking }
    return .unavailable
  }
  public mutating func failed(_ failure: Failure, at now: Date) -> Result {
    guard intent else { return .none }
    if system && failure == .unavailable { return giveUp() }
    problem = failure
    clearAt = now.addingTimeInterval(8)
    if failure != .transcription { stop() }
    return .none
  }
  public mutating func ended(at now: Date) -> Result {
    guard intent, phase == .listening || phase == .preparing else { return .none }
    if hasResult { return start(at: now) }
    failures = now.timeIntervalSince(began) < 1 ? failures + 1 : 0
    if failures >= 3 { return giveUp() }
    phase = .waiting
    deadline = now.addingTimeInterval(0.3)
    return .none
  }
  public var next: Date? { [clearAt, deadline].compactMap { $0 }.min() }
  public mutating func advance(at now: Date) -> Result {
    if let clearAt, now >= clearAt {
      self.clearAt = nil
      problem = nil
    }
    guard intent, let deadline, now >= deadline else { return .none }
    if phase == .waiting { return start(at: now) }
    if phase == .preparing { return giveUp() }
    return .none
  }
}

@Observable @MainActor public final class IDEDictation {
  public struct Input: Identifiable, Sendable {
    public enum Kind: Sendable { case system, onDevice }
    public let id, label: String
    public let kind: Kind
    public let languages: [String]?
    public let engine: any VoiceEngine
    public let prepare: @MainActor @Sendable () async throws -> Void
    public init(
      _ id: String, label: String, kind: Kind, languages: [String]? = nil, engine: any VoiceEngine,
      prepare: @escaping @MainActor @Sendable () async throws -> Void = {}
    ) {
      self.id = id
      self.label = label
      self.kind = kind
      self.languages = languages
      self.engine = engine
      self.prepare = prepare
    }
  }
  public enum Block: Sendable { case unsupported, language }
  public static let preferenceKey = "molecule.ide.voiceEngine"
  public static let sessionKey = "molecule.ide.webSpeechDead"
  public let inputs: [Input]
  public let workspace: IDEWorkspaceSession
  public let interactive: Bool
  public var language: String
  public private(set) var state = IDEListening()
  public private(set) var selected: String?
  public private(set) var interim = ""
  public private(set) var snippets: [String] = []
  public private(set) var mounted = true
  public var started: @MainActor () -> Void = {}
  public var inserted: @MainActor (String) -> Void = { _ in }
  public var closePopups: @MainActor () -> Void = {}
  private let storage, session: any Storage
  private var recording: Task<Void, Never>?
  private var timer: Task<Void, Never>?
  private var epoch = UUID()
  private var active: Input?
  public init(
    _ workspace: IDEWorkspaceSession, inputs: [Input],
    language: String = Locale.preferredLanguages.first ?? "en-US", interactive: Bool = true,
    storage: any Storage = MemoryStorage(), session: any Storage = MemoryStorage()
  ) {
    self.workspace = workspace
    self.inputs = inputs
    self.language = language
    self.interactive = interactive
    self.storage = storage
    self.session = session
  }
  public var notice: String? {
    if let problem = state.problem {
      switch problem {
      case .denied:
        return t("ide.chat.voiceMicBlocked", defaultValue: "Microphone access is blocked.")
      case .unavailable:
        return t("ide.chat.voiceUnavailable", defaultValue: "Dictation is unavailable.")
      case .transcription:
        return t("ide.chat.voiceTranscribeFailed", defaultValue: "Transcription failed.")
      }
    }
    return state.phase == .preparing
      ? t("ide.chat.voicePreparing", defaultValue: "Preparing dictation…") : nil
  }
  public func block(_ input: Input) -> Block? {
    guard !(input.kind == .system && state.disabled), input.engine.recognitionAvailable else {
      return .unsupported
    }
    return VoiceSession.covers(language, languages: input.languages) ? nil : .language
  }
  public func restore() async {
    mounted = true
    let ticket = epoch
    let disabled = try? await session.get(Self.sessionKey, as: String.self)
    let saved = try? await storage.get(Self.preferenceKey, as: String.self)
    guard mounted, ticket == epoch, !state.intent else { return }
    state.restoreDisabled(disabled == "1")
    selected = inputs.first { $0.id == saved && block($0) == nil }?.id
  }
  public func choose(_ id: String, autoStart: Bool = true) async {
    guard mounted, !workspace.readOnly, let input = inputs.first(where: { $0.id == id }),
      block(input) == nil
    else { return }
    stop()
    let ticket = epoch
    selected = id
    try? await storage.set(id, for: Self.preferenceKey)
    if autoStart, mounted, epoch == ticket { begin() }
  }
  public func pick() {
    guard mounted, !workspace.readOnly else { return }
    stop()
    closePopups()
    state.pick()
  }
  public func toggle() { if state.intent { stop() } else { begin() } }
  public func begin() {
    guard mounted, !workspace.readOnly, !state.intent else { return }
    let explicit = inputs.first { $0.id == selected && block($0) == nil }
    if explicit == nil && interactive && !inputs.isEmpty {
      pick()
      return
    }
    guard
      let input = explicit ?? inputs.first(where: { $0.kind == .system && block($0) == nil })
        ?? inputs.first(where: { block($0) == nil })
    else {
      _ = state.begin(system: false, interactive: false, at: Date())
      _ = state.failed(.unavailable, at: Date())
      schedule()
      return
    }
    started()
    active = input
    react(state.begin(system: input.kind == .system, interactive: interactive, at: Date()))
  }
  private func invalidate() {
    epoch = UUID()
    timer?.cancel()
    timer = nil
    recording?.cancel()
    recording = nil
    interim = ""
  }
  public func stop() {
    invalidate()
    let prior = active
    active = nil
    state.stop()
    prior?.engine.stopListening()
    schedule()
  }
  public func stopForSubmit() {
    stop()
    snippets = []
  }
  public func dispose() {
    mounted = false
    state.reset()
    stopForSubmit()
  }
  private func schedule() {
    timer?.cancel()
    guard mounted, let next = state.next else { return }
    let ticket = epoch
    timer = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow))) } catch { return }
      guard let self, self.mounted, self.epoch == ticket else { return }
      self.react(self.state.advance(at: Date()))
    }
  }
  private func react(_ result: IDEListening.Result) {
    switch result {
    case .none:
      if !state.intent {
        invalidate()
        let prior = active
        active = nil
        prior?.engine.stopListening()
      }
    case .start:
      guard let input = active else {
        stop()
        return
      }
      invalidate()
      let ticket = epoch
      let local = input.kind == .onDevice
      var options = VoiceSession.Recognition(language: language)
      options.continuous = true
      options.interimResults = !local
      recording = Task { [weak self] in
        do {
          try await input.prepare()
          guard self?.epoch == ticket, !Task.isCancelled else { return }
          let stream = try input.engine.listen(options)
          self?.state.ready()
          self?.schedule()
          for try await part in stream {
            guard let self, self.epoch == ticket, !Task.isCancelled else { return }
            self.state.heard()
            let text = part.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard part.isFinal else {
              if !local { self.interim = text }
              continue
            }
            self.interim = ""
            guard !text.isEmpty else { continue }
            if self.workspace.draft.last?.isWhitespace == false { self.workspace.draft += " " }
            self.workspace.draft += text
            self.snippets.append(text)
            self.inserted(text)
          }
          guard let self, self.epoch == ticket, !Task.isCancelled else { return }
          self.react(self.state.ended(at: Date()))
        } catch {
          guard let self, self.epoch == ticket, !Task.isCancelled else { return }
          if case VoiceFailure.noSpeech = error {
            self.react(self.state.ended(at: Date()))
            return
          }
          let problem: IDEListening.Failure
          switch error {
          case VoiceFailure.denied, DeviceError.denied: problem = .denied
          case VoiceFailure.transcription: problem = .transcription
          default: problem = .unavailable
          }
          let action = self.state.failed(problem, at: Date())
          if problem == .transcription {
            self.react(self.state.ended(at: Date()))
          } else {
            self.react(action)
          }
        }
      }
    case .unavailable:
      invalidate()
      let failed = active
      active = nil
      failed?.engine.stopListening()
      let ticket = epoch
      if failed?.kind == .system {
        selected = nil
        if interactive { closePopups() }
        recording = Task { [weak self, storage, session] in
          try? await session.set("1", for: Self.sessionKey)
          guard let self, self.epoch == ticket, self.mounted else { return }
          try? await storage.remove(Self.preferenceKey)
          guard self.epoch == ticket, self.mounted, !self.interactive else { return }
          self.begin()
        }
      } else {
        _ = state.begin(system: false, interactive: false, at: Date())
        _ = state.failed(.unavailable, at: Date())
      }
    }
    schedule()
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI
  public struct MoleculeIDEMicrophone: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: IDEDictation
    public init(_ model: IDEDictation) { self.model = model }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Button(
            model.state.intent
              ? t("ide.chat.voiceStop", defaultValue: "Stop dictation")
              : t("ide.chat.voiceStart", defaultValue: "Dictate")
          ) { model.toggle() }
          Button(t("ide.chat.mic", defaultValue: "Microphone")) { model.pick() }
        }.disabled(model.workspace.readOnly)
        if !model.interim.isEmpty { Text(model.interim) }
        if let notice = model.notice { Text(notice).font(theme.captionFont) }
        if model.state.phase == .picking {
          ForEach(model.inputs) { input in
            Button(input.label) { Task { await model.choose(input.id) } }.disabled(
              model.block(input) != nil)
          }
        }
      }.task { await model.restore() }.onDisappear { model.dispose() }
    }
  }
#endif
