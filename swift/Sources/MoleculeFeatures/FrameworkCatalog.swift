import Foundation
import MoleculeCore

public struct FrameworkAgentIdentity: Sendable, Equatable {
  public let agentName, productName: String
  public init(agentName: String, productName: String) {
    self.agentName = agentName
    self.productName = productName
  }
  public static let neutral = Self(agentName: "the assistant", productName: "the IDE")
}

/// Keep successful catalogs and in-flight requests local to one provider tree.
/// Endpoints with the same URL can still carry different authentication.
@MainActor public final class FrameworkModelCache {
  private struct Key: Hashable {
    let endpoint: UUID
    let project: String
  }
  private struct Entry {
    let id = UUID()
    let task: Task<ModelCatalog, Error>
  }
  private var entries: [Key: Entry] = [:]
  public init() {}
  public func load(_ endpoint: AssistantEndpoint, projectID: String?) async throws -> ModelCatalog {
    let key = Key(endpoint: endpoint.cacheIdentity, project: projectID ?? "")
    if let current = entries[key] { return try await current.task.value }
    let entry = Entry(
      task: Task {
        try await ModelCatalog.load(endpoint, projectID: key.project.isEmpty ? nil : key.project)
      })
    entries[key] = entry
    do { return try await entry.task.value } catch {
      if entries[key]?.id == entry.id { entries[key] = nil }
      throw error
    }
  }
  public func reset() {
    for entry in entries.values { entry.task.cancel() }
    entries.removeAll()
  }
}
extension FrameworkHooks {
  public func resetAIModelsCache() { context.modelCache.reset() }
  public func routedView<Output>(_ render: (RouteEntry, [String: String]) -> Output) async throws
    -> Output
  {
    let service = try await useRouterInstance()
    return render(service.entry, service.params)
  }
}
#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeRoutedView<Content: View>: View {
    private let router: any RoutingProvider
    private let render: (RouteEntry, [String: String]) -> Content
    public init(
      _ router: any RoutingProvider,
      @ViewBuilder render: @escaping (RouteEntry, [String: String]) -> Content
    ) {
      self.router = router
      self.render = render
    }
    public var body: some View { render(router.entry, router.params) }
  }
#endif
