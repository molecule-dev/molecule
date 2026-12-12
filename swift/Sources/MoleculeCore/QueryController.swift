import Foundation
import Observation

public struct ListRequest: Sendable {
  public let filters: [String: String]
  public let pageSize, offset: Int
  public let viewer: String
  public var key: [String] {
    [String(pageSize), String(offset)] + filters.keys.sorted().flatMap { [$0, filters[$0] ?? ""] }
  }
  public init?(
    viewer: String?, canLoad: Bool, filters: [String: String] = [:], pageSize: Int, offset: Int
  ) {
    guard let viewer, !viewer.isEmpty, canLoad, pageSize > 0, offset >= 0 else { return nil }
    self.filters = filters
    self.pageSize = pageSize
    self.offset = offset
    self.viewer = viewer
  }
}

/// A query belongs to one principal. Previous page content may remain visible
/// during navigation, but cannot supply an identity for an edit action.
@MainActor @Observable public final class QueryController<Value: Sendable> {
  public enum Content {
    case pending, missing, empty
    case failed(any Error)
    case loaded(Value)
  }
  public struct Request: Sendable {
    public let viewer: String
    public let key: [String]
    public let ttl: Duration
    public let load: @Sendable () async throws -> Value?
    public init(
      viewer: String, key: [String], ttl: Duration = .seconds(30),
      load: @escaping @Sendable () async throws -> Value?
    ) {
      self.viewer = viewer
      self.key = [viewer] + key
      self.ttl = ttl
      self.load = load
    }
  }
  public private(set) var data: Value?
  public private(set) var error: (any Error)?
  public private(set) var loading = false
  public private(set) var previous = false
  public private(set) var answered = false
  public private(set) var updatedAt: Date?
  private var active: Request?
  private var generation: UInt64 = 0
  private let cache: QueryCache<Value?>
  public init(cache: QueryCache<Value?> = .init()) { self.cache = cache }
  public func content(
    recordID: ((Value) -> String?)? = nil, empty: (Value) -> Bool = { _ in false },
    missing: (any Error) -> Bool = { _ in false }
  ) -> Content {
    guard let data else {
      if let error { return missing(error) ? .missing : .failed(error) }
      return answered ? .missing : .pending
    }
    if previous && (recordID != nil || empty(data)) { return .pending }
    if let recordID, recordID(data)?.isEmpty != false { return .pending }
    return empty(data) ? .empty : .loaded(data)
  }
  public func prefetch(_ request: Request) async throws {
    _ = try await cache.fetch(request.key, ttl: request.ttl, load: request.load)
  }
  public func select(_ request: Request?, keepPrevious: Bool = false, force: Bool = false) async {
    generation &+= 1
    let version = generation
    let old = active
    active = request
    let same = old?.key == request?.key
    previous = !same && keepPrevious && data != nil && old?.viewer == request?.viewer
    if !same && !previous {
      data = nil
      updatedAt = nil
      answered = false
    }
    error = nil
    guard let request else {
      loading = false
      return
    }
    loading = true
    if force { await cache.invalidate(prefix: request.key) }
    guard version == generation else { return }
    do {
      let response = try await cache.fetch(request.key, ttl: request.ttl, load: request.load)
      guard generation == version else { return }
      data = response
      answered = true
      updatedAt = Date()
    } catch {
      guard generation == version else { return }
      if previous {
        data = nil
        updatedAt = nil
        answered = false
      }
      self.error = error
    }
    loading = false
    previous = false
  }
  public func refetch() async { await select(active, force: true) }
  public func setData(_ value: Value?) async {
    guard let request = active else { return }
    generation &+= 1
    data = value
    error = nil
    loading = false
    previous = false
    answered = true
    updatedAt = Date()
    await cache.store(value, for: request.key, ttl: request.ttl)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeQueryContent<Value: Sendable, BodyView: View>: View {
    private let query: QueryController<Value>
    private let recordID: ((Value) -> String?)?
    private let empty: (Value) -> Bool
    private let display: (QueryController<Value>.Content) -> BodyView
    public init(
      _ query: QueryController<Value>, recordID: ((Value) -> String?)? = nil,
      empty: @escaping (Value) -> Bool = { _ in false },
      @ViewBuilder display: @escaping (QueryController<Value>.Content) -> BodyView
    ) {
      self.query = query
      self.recordID = recordID
      self.empty = empty
      self.display = display
    }
    public var body: some View {
      display(query.content(recordID: recordID, empty: empty)).id(
        query.data.flatMap { recordID?($0) })
    }
  }
#endif
