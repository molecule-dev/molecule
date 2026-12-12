import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor CatalogTransport: HTTPTransport {
  private(set) var queries: [String] = []
  func send(_ request: URLRequest) async throws -> HTTPResult {
    queries.append(request.url?.query ?? "")
    if queries.count == 1 { throw URLError(.timedOut) }
    return HTTPResult(
      status: 200,
      data: Data(
        #"{"models":[{"id":"local","provider":"host","label":"Local"}],"defaults":{"plan":"local"}}"#
          .utf8))
  }
}

@MainActor final class FrameworkCatalogTests: XCTestCase {
  private func compare(_ renderer: FrameworkHooks.Renderer) async throws {
    let source = try loadBindingReference()
    let url = try XCTUnwrap(URL(string: "https://native.example/api"))
    let context = try FrameworkContext(
      AppRuntime(baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage()))
    await context.provide(ThemeProvider.bond, ThemeProvider())
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    await context.provide(LocaleController.bond, context.runtime.locale)
    let identity = FrameworkAgentIdentity.neutral
    try await source.verifyValue(
      "DEFAULT_AGENT_IDENTITY", "names the neutral agent and product", renderer: renderer,
      context: context, fields: ["agentName": "value", "productName": "value"],
      steps: [
        { _ in
          .object([
            "agentName": .string(identity.agentName), "productName": .string(identity.productName),
          ])
        }
      ])
    try await source.verifyValue(
      "DEFAULT_AGENT_NAME", "is the neutral agent name", renderer: renderer, context: context,
      steps: [{ _ in .string(identity.agentName) }])
    try await source.verifyValue(
      "DEFAULT_PRODUCT_NAME", "is the neutral product name", renderer: renderer, context: context,
      steps: [{ _ in .string(identity.productName) }])
    let router = try NavigationAdapter(routes: [.init("/"), .init("/items/:id")])
    await context.provide(Navigation.adapter, router)
    for (name, path) in [
      ("renders the routing bond's routed view", "/"),
      ("renders the routed view at a nested route", "/items/7"),
    ] {
      if path != "/" { _ = try await router.navigate(path, options: .init()) }
      try await source.verifyValue(
        "RoutedView", name, renderer: renderer, context: context, route: { router.entry.pathname },
        steps: [
          { hooks in
            try await hooks.routedView { _, parameters in
              .string(parameters["id"].map { "Item " + $0 } ?? "Routed page")
            }
          }
        ])
    }
    let wire = CatalogTransport()
    let endpoint = AssistantEndpoint(url, http: wire)
    let other = AssistantEndpoint(url, http: wire)
    let hooks = FrameworkHooks(renderer, context: context)
    do {
      _ = try await hooks.useAIModels(endpoint)
      XCTFail("Expected initial transport failure")
    } catch { XCTAssertEqual((error as? URLError)?.code, .timedOut) }
    async let first = hooks.useAIModels(endpoint)
    async let second = hooks.useAIModels(endpoint, projectID: "")
    let catalogs = try await [first, second]
    XCTAssertEqual(catalogs.first?.models.first?.id, "local")
    XCTAssertEqual(catalogs.last?.defaults?["plan"], "local")
    _ = try await hooks.useAIModels(endpoint, projectID: "a&b")
    _ = try await hooks.useAIModels(other)
    _ = try await hooks.useAIModels(endpoint)
    let initial = await wire.queries
    XCTAssertEqual(initial, ["", "", "projectId=a%26b", ""])
    try await source.verifyValue(
      "resetAIModelsCache", "clearing the caches returns nothing", renderer: renderer,
      context: context,
      steps: [
        { scope in
          scope.resetAIModelsCache()
          return .null
        }
      ])
    _ = try await hooks.useAIModels(endpoint)
    let total = await wire.queries.count
    XCTAssertEqual(total, 5)
    await hooks.unmount()
  }
  func testReactCatalog() async throws { try await compare(.react) }
  func testReactNativeCatalog() async throws { try await compare(.reactNative) }
  func testAngularCatalog() async throws { try await compare(.angular) }
  func testVueCatalog() async throws { try await compare(.vue) }
  func testSolidCatalog() async throws { try await compare(.solid) }
  func testSvelteCatalog() async throws { try await compare(.svelte) }
}
