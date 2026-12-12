import Foundation
import MoleculeAuth
import MoleculeCore

extension FrameworkHooks {
  public func useThemeColors() async throws -> [String: String] { try await useTheme().colors }
  public func useThemeMode() async throws -> String {
    try await useTheme().isDark ? "dark" : "light"
  }
  public func useIsAuthenticated() async throws -> Bool {
    let provider = try await service(AppRuntime.authKey)
    if let client = provider as? FrameworkAuthClient { return client.isAuthenticated() }
    return await provider.user != nil
  }
  public func useSessionReady<T>(
    _ session: FrameworkContext.Session? = nil, content: () -> T, fallback: () -> T
  ) -> T {
    (session ?? context.session).render(children: content, fallback: fallback)
  }
}

/// Reads Molecule conformance documents without discarding unknown fields.
/// Extra calls, leaked listeners and a missing snapshot are distinct failures.
public struct FrameworkReference: Decodable, Sendable {
  public let exports: [String]
  public let cases: [String: [String: SocketValue]]
  public struct Difference: Error, Equatable {
    public let component, scenario, path: String
    public let expected, actual: SocketValue?
  }
  public func compare(_ component: String, _ scenario: String, actual: SocketValue) throws {
    func check(_ expected: SocketValue?, _ received: SocketValue?, _ path: String) throws {
      switch (expected, received) {
      case (.object(let a), .object(let b)):
        for key in Set(a.keys).union(b.keys).sorted() {
          try check(a[key], b[key], path + "." + key)
        }
      case (.array(let a), .array(let b)):
        for i in 0..<max(a.count, b.count) {
          try check(i < a.count ? a[i] : nil, i < b.count ? b[i] : nil, path + "[\\(i)]")
        }
      default:
        if expected != received {
          throw Difference(
            component: component, scenario: scenario, path: path, expected: expected,
            actual: received)
        }
      }
    }
    try check(cases[component]?[scenario], actual, "$")
  }
  @MainActor public func verifyValue(
    _ component: String, _ scenario: String, renderer: FrameworkHooks.Renderer,
    context: FrameworkContext, route: (@MainActor () -> String)? = nil,
    fields: [String: String]? = nil,
    kind: String = "value", listeners: @MainActor () async -> [String: Int] = { [:] },
    steps: [@MainActor (FrameworkHooks) async throws -> SocketValue],
    calls: @MainActor () async -> [SocketValue] = { [] }
  ) async throws {
    let scope = FrameworkHooks(renderer, context: context)
    var snapshots: [SocketValue] = []
    do {
      for step in steps {
        let value = try await step(scope)
        if scope.mounted {
          let path: String
          if let route {
            path = route()
          } else {
            path = try await context.router().getState().current.path
          }
          snapshots.append(.object(["result": value, "route": .string(path)]))
        } else {
          snapshots.append(.null)
        }
      }
    } catch {
      await scope.unmount()
      throw error
    }
    await scope.unmount()
    guard scope.resourceCount == 0 else {
      throw Difference(
        component: component, scenario: scenario, path: "$.resources", expected: .integer(0),
        actual: .integer(Int64(scope.resourceCount)))
    }
    var listenerCounts = try await context.listenerCounts()
    listenerCounts.merge(await listeners()) { current, added in current + added }
    let shape: SocketValue =
      fields.map {
        .object(["kind": .string("object"), "fields": .object($0.mapValues(SocketValue.string))])
      } ?? .object(["kind": .string(kind)])
    let actual: SocketValue = .object([
      "shape": shape, "snapshots": .array(snapshots),
      "calls": .array(await calls()),
      "listenersAfterUnmount": .object(listenerCounts.mapValues { .integer(Int64($0)) }),
    ])
    try compare(component, scenario, actual: actual)
  }
}
extension FrameworkContext {
  fileprivate func listenerCounts() async throws -> [String: Int] {
    let theme = try await require(ThemeProvider.bond)
    let locale = try await require(LocaleController.bond)
    let navigation = try await router()
    return [
      "auth": await runtime.auth.observerCount, "i18n": await locale.observerCount,
      "theme": theme.observerCount, "router": await navigation.observerCount,
    ]
  }
}
