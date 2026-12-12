import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeUI
import Observation

@MainActor @Observable public final class AppRuntime {
  public enum Appearance: String, CaseIterable, Sendable { case light, dark, system }
  public static let storageKey = Bond<any Storage>("storage")
  public static let authKey = Bond<any AuthProvider>("auth")
  public static let themeKey = Bond<MoleculeTheme>("theme")
  public static let stateKey = Bond<StateStore<[String: String]>>("state")
  public static let routerKey = Bond<StateStore<Navigation>>("routing")
  public static let queryKey = Bond<QueryCache<Data>>("query")
  public let registry = BondRegistry()
  public let auth: AuthViewModel
  public let api: APIClient
  public let authenticated: APIClient
  public let locale: LocaleController
  public let storage: any Storage
  public let state = StateStore([String: String]())
  public let router: StateStore<Navigation>
  public let cache = QueryCache<Data>()
  public private(set) var appearance: Appearance = .light
  public private(set) var theme = MoleculeTheme()
  public private(set) var ready = false
  public private(set) var startupError: (any Error)?
  public private(set) var session: AuthViewModel.Snapshot?
  private let glass: Bool
  private var darkSystem: Bool
  @ObservationIgnored private var listener: Task<Void, Never>?
  public init(
    baseURL: URL, storage: any Storage, credentials: any Storage, mode: SessionMode = .cookie,
    transport: any HTTPTransport = HTTPClient(), primary: String = "en", start: String = "/",
    glass: Bool = false, darkSystem: Bool = false
  ) throws {
    guard let location = Navigation.Location(start) else { throw URLError(.badURL) }
    router = StateStore(Navigation(location))
    self.storage = storage
    self.glass = glass
    self.darkSystem = darkSystem
    auth = AuthViewModel(baseURL: baseURL, storage: credentials, mode: mode, transport: transport)
    api = APIClient(baseURL: baseURL, transport: transport)
    authenticated = APIClient(baseURL: baseURL, transport: SessionTransport(auth))
    locale = try LocaleController(primary: primary, storage: storage)
  }
  deinit { listener?.cancel() }
  public func setAppearance(_ value: Appearance) async throws {
    try await storage.set(value.rawValue, for: "molecule-theme")
    await apply(value)
  }
  public func systemChanged(dark: Bool) async {
    darkSystem = dark
    if appearance == .system { await apply(.system) }
  }
  private func apply(_ value: Appearance) async {
    appearance = value
    let dark = value == .system ? darkSystem : value == .dark
    theme = glass ? (dark ? .glassDark : .glass) : (dark ? .dark : MoleculeTheme())
    await registry.setProvider(Self.themeKey, theme)
  }
  public func start(configure: @MainActor (BondRegistry) async throws -> Void = { _ in })
    async throws
  {
    ready = false
    startupError = nil
    listener?.cancel()
    await registry.bond(Self.storageKey, storage)
    await registry.bond(Self.authKey, auth)
    await registry.bond(Self.stateKey, state)
    await registry.bond(Self.routerKey, router)
    await registry.bond(Self.queryKey, cache)
    await registry.bond(APIClient.bond, api)
    await registry.bond(APIClient.bond, name: "session", authenticated)
    await registry.bond(LocaleController.bond, locale)
    await registry.setFont(try FontDefinition.load("arimo"))
    await MoleculeIcons.iconSet.setIconSet(in: registry)
    #if canImport(UIKit) || canImport(AppKit)
      await registry.bond(DeviceBonds.clipboard, AppleClipboard())
    #endif
    let saved = try? await storage.get("molecule-theme", as: String.self)
    await apply(saved.flatMap(Appearance.init(rawValue:)) ?? .light)
    try await locale.restore()
    try await configure(registry)
    do { try await auth.restore() } catch { startupError = error }
    session = await auth.snapshot
    let changes = await auth.subscribe()
    listener = Task { [weak self] in
      for await change in changes {
        guard let self, !Task.isCancelled else { break }
        if self.session?.user?.id != change.user?.id { await self.cache.invalidate() }
        self.session = change
      }
    }
    ready = true
  }
  public func stop() async {
    listener?.cancel()
    listener = nil
    ready = false
    session = nil
    await auth.destroy()
    await cache.invalidate()
    await registry.reset()
  }
}
#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeRoot<Content: View, Loading: View>: View {
    @Environment(\.colorScheme) private var scheme
    private let runtime: AppRuntime
    private let content: (AppRuntime) -> Content
    private let loading: () -> Loading
    private let onFailure: (any Error) -> Void
    public init(
      _ runtime: AppRuntime, onFailure: @escaping (any Error) -> Void,
      @ViewBuilder loading: @escaping () -> Loading,
      @ViewBuilder content: @escaping (AppRuntime) -> Content
    ) {
      self.runtime = runtime
      self.content = content
      self.loading = loading
      self.onFailure = onFailure
    }
    public var body: some View {
      Group { if runtime.ready { content(runtime) } else { loading() } }
        .environment(\.moleculeTheme, runtime.theme)
        .task { if !runtime.ready { do { try await runtime.start() } catch { onFailure(error) } } }
        .task(id: scheme) { await runtime.systemChanged(dark: scheme == .dark) }
    }
  }
#endif
