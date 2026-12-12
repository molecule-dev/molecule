import Foundation
import MoleculeCore
import XCTest

/// Deterministic two-way barrier for operations suspended at a known point.
@MainActor private final class ContractGate {
  var entered = false
  private var began: CheckedContinuation<Void, Never>?
  private var finish: CheckedContinuation<Void, Never>?
  func wait() async { if !entered { await withCheckedContinuation { began = $0 } } }
  func block() async {
    await withCheckedContinuation {
      finish = $0
      entered = true
      began?.resume()
      began = nil
    }
  }
  func release() {
    finish?.resume()
    finish = nil
  }
}

@MainActor private final class ContractLog<Value> {
  var values: [Value] = []
  func append(_ value: Value) { values.append(value) }
}
private enum ContractFailure: Error, Equatable, LocalizedError {
  case invalid, offline
  var errorDescription: String? { self == .invalid ? "Invalid" : "Offline" }
}

final class StateContractTests: XCTestCase {
  private struct Root: Sendable, Equatable {
    var count: Int
    var title: String
  }
  @MainActor func testStateRedux() async throws {
    let count = ReduxSlice<Int>(
      "count", initial: 0,
      reducers: [
        "add": { state, payload in
          guard case .integer(let n) = payload else { return }
          state += Int(n)
        }
      ])
    let title = ReduxSlice<String>(
      "title", initial: "initial",
      reducers: [
        "rename": { state, payload in
          if case .string(let value) = payload { state = value }
        }
      ])
    let provider = ReduxProvider()
    let initial = Root(count: count.initial, title: title.initial)
    let store = provider.createStore(
      initial, name: "app", preloaded: Root(count: 4, title: "Loaded"),
      reducers: [count.at(\Root.count), title.at(\Root.title)],
      interceptors: [{ _, action in action.type == "blocked" ? nil : action }])
    var states = await store.subscribe().makeAsyncIterator()
    var changes = await store.transitions().makeAsyncIterator()
    let first = await states.next()
    XCTAssertEqual(first, Root(count: 4, title: "Loaded"))
    await store.dispatch(.init("blocked"))
    await store.dispatch(count.action("add", .integer(3)))
    let added = await changes.next()
    XCTAssertEqual(added?.previous, first)
    XCTAssertEqual(added?.current, Root(count: 7, title: "Loaded"))
    XCTAssertEqual(added?.action.type, "count/add")
    var projections = 0
    let selector = ReduxSelector<Root, [Int], Int>(
      { [$0.count, 2] },
      project: { input in
        projections += 1
        return input.reduce(1, *)
      })
    let before = await store.getState()
    XCTAssertEqual(selector(before), 14)
    await store.dispatch(title.action("rename", .string("New")))
    let after = await store.getState()
    XCTAssertEqual(after.title, "New")
    XCTAssertEqual(selector(after), 14)
    XCTAssertEqual(projections, 1)
    await store.reset()
    let reset = await store.getState()
    XCTAssertEqual(selector(reset), 0)
    XCTAssertEqual(projections, 2)
    let patchable = provider.createStore(
      ["a": 1, "b": 2],
      middleware: [
        { old, next in
          var next = next
          next["a"] = (next["a"] ?? 0) + (old["a"] ?? 0)
          return next
        }, { _, next in next.mapValues { $0 * 2 } },
      ])
    await patchable.patch(["a": 3])
    let merged = await patchable.getState()
    XCTAssertEqual(merged, ["a": 8, "b": 4])
    await patchable.destroy()
    await patchable.setState(["a": 50])
    let disposed = await patchable.getState()
    XCTAssertEqual(disposed, ["a": 1, "b": 2])
  }
  @MainActor func testAsyncReduxActions() async throws {
    let store = ReduxStore(4)
    var stream = await store.transitions().makeAsyncIterator()
    let load = ReduxAsyncAction("profile/load")
    let value = try await load(store, argument: .string("v")) { arg, api in
      XCTAssertEqual(arg, .string("v"))
      await api.update { $0 + 2 }
      return .integer(Int64(await api.getState()))
    }
    XCTAssertEqual(value, .integer(6))
    do {
      _ = try await load(store) { _, _ in throw ContractFailure.offline }
      XCTFail("Expected failure")
    } catch { XCTAssertEqual(error as? ContractFailure, .offline) }
    await store.destroy()
    var actions: [ReduxAction] = []
    while let item = await stream.next() { actions.append(item.action) }
    XCTAssertEqual(
      actions,
      [
        .init(load.pending, .string("v")), .init("molecule/setState"),
        .init(load.fulfilled, .integer(6)), .init(load.pending),
        .init(load.rejected, .string("Offline")),
      ])
  }
  @MainActor func testQueryMemory() async throws {
    let registry = BondRegistry()
    await registry.bond(QueryEnvironment.bond, MemoryQueryProvider())
    let provider = try await registry.require(QueryEnvironment.bond)
    XCTAssertEqual(provider.name, "memory")
    let environment = QueryEnvironment(provider)
    let client = environment.client
    XCTAssertTrue(client === environment.client)
    let key: QueryKey = [
      .string("tags"), .object(["z": .integer(1), "a": .array([.null, .bool(true)])]),
    ]
    let equivalent: QueryKey = [
      .string("tags"), .object(["a": .array([.null, .bool(true)]), "z": .integer(1)]),
    ]
    XCTAssertEqual(key, equivalent)
    XCTAssertEqual(key.hashQueryKey, #"["tags",{"a":[null,true],"z":1}]"#)
    XCTAssertTrue(key.starts(with: [.string("tags")]))
    XCTAssertFalse(key.starts(with: [.string("tag")]))
    let calls = ContractLog<Int>()
    let options = QueryOptions<[Int]>(
      key,
      normalize: { values in
        if values.contains(-1) { throw ContractFailure.invalid }
        return Set(values).sorted()
      },
      fetch: {
        calls.append(1)
        return [2, 3, 2]
      })
    XCTAssertEqual(client.state(key, as: [Int].self).status, .idle)
    try client.set(key, [4, 4, 1])
    let timestamp = client.state(key, as: [Int].self).updatedAt
    let seed = try await client.fetch(options)
    XCTAssertEqual(seed, [1, 4])
    XCTAssertEqual(timestamp, client.state(key, as: [Int].self).updatedAt)
    XCTAssertTrue(calls.values.isEmpty)
    client.invalidate([.string("tags")])
    var states: [QuerySnapshot<[Int]>] = []
    let cancel = try client.subscribe(options) { states.append($0) }
    let loaded = try await client.fetch(options)
    XCTAssertEqual(loaded, [2, 3])
    XCTAssertEqual(calls.values, [1])
    XCTAssertTrue(states.contains { $0.isFetching && $0.data == [1, 4] })
    XCTAssertEqual(states.last?.status, .success)
    XCTAssertThrowsError(try client.set(key, [-1]))
    XCTAssertEqual(client.get(equivalent, as: [Int].self), [2, 3])
    cancel()
    let count = states.count
    try client.set(key, [3, 3, 1])
    XCTAssertEqual(states.count, count)
    XCTAssertEqual(client.get(key, as: [Int].self), [1, 3])
    client.prefetchQuery(
      QueryOptions<Int>([.string("disabled")]) { 1 }, network: .init(effectiveType: "slow-2g"))
    XCTAssertEqual(client.state([.string("disabled")], as: Int.self).status, .idle)
    XCTAssertFalse(QueryNetwork(saveData: true).shouldPrefetch)
    XCTAssertTrue(QueryNetwork(effectiveType: "4g").shouldPrefetch)
    let job = QueryNetwork().whenIdle(delay: .seconds(60)) { XCTFail("Cancelled idle work") }
    job.cancel()
    await job.value
    environment.reset()
    XCTAssertFalse(client === environment.client)
    try client.set(key, [3, 3])
    XCTAssertEqual(client.get(key, as: [Int].self), [3, 3])
  }
  @MainActor func testSupersededQueryDemand() async throws {
    let client = MemoryQueryClient()
    let key: QueryKey = [.string("value")]
    let gate = ContractGate()
    let options = QueryOptions<Int>(key) {
      await gate.block()
      return 5
    }
    let direct = Task { try await client.fetch(options) }
    await gate.wait()
    let unsubscribe = try client.subscribe(options) { _ in }
    unsubscribe()
    XCTAssertTrue(client.state(key, as: Int.self).isFetching)
    try client.set(key, 99)
    gate.release()
    let old = try await direct.value
    XCTAssertEqual(old, 5)
    XCTAssertEqual(client.get(key, as: Int.self), 99)
    let second = ContractGate()
    client.invalidate(key)
    let pending = Task {
      try await client.fetch(
        QueryOptions<Int>(key) {
          await second.block()
          return 6
        })
    }
    await second.wait()
    try client.set(key, 100)
    client.clear()
    second.release()
    do {
      _ = try await pending.value
      XCTFail("Clear should cancel superseded reads")
    } catch { XCTAssertTrue(error is CancellationError) }
    XCTAssertEqual(client.state(key, as: Int.self).status, .idle)
  }
  @MainActor func testObserverCancellationAndFailures() async throws {
    let client = MemoryQueryClient()
    let key: QueryKey = [.string("observed")]
    let gate = ContractGate()
    let signal = ContractGate()
    let options = QueryOptions<Int>(key) {
      await gate.block()
      XCTAssertTrue(Task.isCancelled)
      await signal.block()
      return 4
    }
    let first = try client.subscribe(options) { _ in }
    let second = try client.subscribe(options) { _ in }
    await gate.wait()
    first()
    XCTAssertTrue(client.state(key, as: Int.self).isFetching)
    second()
    XCTAssertEqual(client.state(key, as: Int.self).status, .idle)
    gate.release()
    await signal.wait()
    signal.release()
    do {
      _ = try await client.fetch(QueryOptions<Int>(key) { throw ContractFailure.offline })
      XCTFail("Missing error")
    } catch { XCTAssertEqual(error as? ContractFailure, .offline) }
    XCTAssertEqual(client.state(key, as: Int.self).status, .error)
    let recovered = try await client.fetch(QueryOptions<Int>(key) { 7 })
    XCTAssertEqual(recovered, 7)
    let forced = try await client.fetch(QueryOptions<Int>(key, staleMs: 0, staleTime: 1000) { 8 })
    XCTAssertEqual(forced, 8)
    XCTAssertNil(client.state(key, as: Int.self).error)
  }
  @MainActor func testQuery() async throws {
    let client = MemoryQueryClient()
    let requests = ContractLog<QueryResource.Request>()
    let row: SocketValue = .object(["id": .string("a/b"), "star": .bool(true)])
    let other: SocketValue = .object(["name": .string("no identity")])
    let resource = QueryResource(name: "items", path: "/items/", client: client, patch: true) {
      request in
      requests.append(request)
      if request.path == "/items/missing" { throw QueryResource.Failure.http(404) }
      if request.path == "/items/invalid" { return .null }
      if request.method == .get && request.path == "/items" {
        return .array([row, row, other, other])
      }
      if request.path == "/page" { return .object(["total": .integer(2)]) }
      return row
    }
    let list = resource.list("alice", params: ["q": .string("a")])
    let page = resource.listPage("alice", params: [:], path: "/page") { value in value }
    let bob = resource.list("bob")
    let aliceDetail = try XCTUnwrap(resource.detail("alice", id: "a/b"))
    XCTAssertNil(resource.detail("alice", id: nil))
    XCTAssertNil(resource.detail("alice", id: ""))
    let missing = try XCTUnwrap(resource.detail("alice", id: "missing"))
    let noRecord = try await client.fetch(missing)
    XCTAssertNil(noRecord)
    XCTAssertEqual(client.state(missing.key, as: SocketValue?.self).status, .success)
    let rows = try await client.fetch(list)
    XCTAssertEqual(rows, [row, other, other])
    XCTAssertNotEqual(list.key, page.key)
    try client.set(bob.key, [other])
    let value = try await resource.update("alice", id: "a/b", input: .object(["star": .bool(true)]))
    XCTAssertEqual(value, row)
    XCTAssertTrue(requests.values.contains { $0.method == .patch && $0.path == "/items/a%2Fb" })
    XCTAssertEqual(client.state(aliceDetail.key, as: SocketValue?.self).data ?? nil, row)
    XCTAssertEqual(client.get(page.key, as: SocketValue.self), .object(["total": .integer(2)]))
    _ = try await resource.toggle("alice", id: "a/b", action: "/star", on: false)
    XCTAssertTrue(
      requests.values.contains { $0.method == .delete && $0.path == "/items/a%2Fb/star" })
    try await resource.remove("alice", id: "a/b")
    XCTAssertEqual(client.get(list.key, as: [SocketValue].self), [other, other])
    XCTAssertEqual(client.get(bob.key, as: [SocketValue].self), [other])
    let removed = try await client.fetch(aliceDetail)
    XCTAssertNil(removed)
    _ = try await resource.create("alice", input: row)
    XCTAssertEqual(client.get(list.key, as: [SocketValue].self), [row, other, other])
    do {
      _ = try await resource.update("alice", id: "invalid", input: row)
      XCTFail("Expected missing record")
    } catch { XCTAssertEqual(error as? QueryResource.Failure, .missingRecord) }
    do {
      try await resource.remove("alice", id: "")
      XCTFail("Expected missing ID")
    } catch { XCTAssertEqual(error as? QueryResource.Failure, .missingID) }
  }
  @MainActor func testPrincipalBinding() async throws {
    let client = MemoryQueryClient()
    let binding = QueryBinding<Int>(client: client)
    let first = QueryOptions<Int>(
      [.string("alice"), .integer(1)], principal: "alice", keepPrevious: true
    ) { 1 }
    try client.set(first.key, 1)
    try binding.select(first)
    XCTAssertEqual(binding.current, 1)
    let second = QueryOptions<Int>(
      [.string("alice"), .integer(2)], principal: "alice", keepPrevious: true
    ) { 2 }
    try binding.select(second)
    XCTAssertEqual(binding.snapshot.data, 1)
    XCTAssertTrue(binding.snapshot.isPreviousData)
    XCTAssertNil(binding.current)
    try binding.select(
      QueryOptions<Int>([.string("bob")], principal: "bob", keepPrevious: true) { 9 })
    XCTAssertNil(binding.snapshot.data)
    XCTAssertFalse(binding.snapshot.isPreviousData)
    binding.clear()
    XCTAssertEqual(binding.snapshot.status, .idle)
  }
  @MainActor func testForms() async throws {
    let registry = BondRegistry()
    await registry.bond(NativeFormProvider.bond, NativeFormProvider())
    let provider = try await registry.require(NativeFormProvider.bond)
    let form = provider.createForm(.init(defaults: ["email": .text("")], mode: .onChange))
    var focused = 0
    let registration = form.register(
      "email",
      schema: .init(
        required: true, email: true, messages: ["required": "Needed", "invalidEmail": "Invalid"]),
      focus: { focused += 1 }, transform: { .text($0.text?.lowercased() ?? "") })
    var events: [Bool] = []
    let token = form.subscribe { events.append($0.validating.contains("email")) }
    try await registration.change(.text("BAD"))
    XCTAssertEqual(events, [true, false])
    XCTAssertEqual(registration.value, .text("bad"))
    XCTAssertEqual(form.field("email").error, "Invalid")
    XCTAssertTrue(form.field("email").dirty)
    var reported: FormController.Errors = [:]
    let invalid = try await form.submit(
      onError: { reported = $0 }, save: { _ in XCTFail("Invalid form submitted") })
    XCTAssertFalse(invalid)
    XCTAssertEqual(focused, 1)
    XCTAssertEqual(reported, ["email": "Invalid"])
    XCTAssertNil(form.submitError)
    try await registration.change(.text("ME@EXAMPLE.ORG"))
    XCTAssertTrue(form.valid)
    do {
      _ = try await form.submit { values in
        XCTAssertEqual(values["email"], .text("me@example.org"))
        XCTAssertTrue(form.submitting)
        XCTAssertFalse(form.field("email").validating)
        throw ContractFailure.offline
      }
      XCTFail("Submission should fail")
    } catch { XCTAssertEqual(error as? ContractFailure, .offline) }
    XCTAssertEqual(form.submitError as? ContractFailure, .offline)
    XCTAssertTrue(form.errors.isEmpty)
    XCTAssertTrue(form.dirty)
    let saved = try await form.submit { _ in XCTAssertNil(form.submitError) }
    XCTAssertTrue(saved)
    XCTAssertEqual(form.submitCount, 3)
    form.unsubscribe(token)
    form.reset()
    XCTAssertFalse(form.submitting || form.dirty)
    XCTAssertTrue(form.touched.isEmpty)
    XCTAssertEqual(form.submitCount, 0)
    form.unregister("email")
    XCTAssertNil(registration.value)
  }
  @MainActor func testHydrationAndNestedEdits() async throws {
    let form = FormController(
      .init(
        defaults: ["name": .text("")],
        values: [
          "id": .number(1), "profile": .object(["age": .number(20), "city": .text("Lyon")]),
        ]))
    form.setValue("profile", .object(["age": .number(20), "city": .text("Paris")]))
    form.setValue("name", .text("Mine"))
    form.setError("name", "Busy")
    form.updateValues(
      ["profile": .object(["age": .number(21), "city": .text("Rome")]), "job": .text("Writer")],
      keepDirty: true, keepOmitted: true)
    XCTAssertEqual(form.values["profile"], .object(["age": .number(21), "city": .text("Paris")]))
    XCTAssertEqual(form.errors["name"], "Busy")
    XCTAssertTrue(form.touched.contains("name"))
    XCTAssertFalse(form.touched.contains("profile"))
    form.updateValues(["team": .text("A")], keepDirty: true, keepOmitted: true)
    XCTAssertEqual(form.values["job"], .text("Writer"))
    XCTAssertEqual(form.values["name"], .text("Mine"))
    form.reset()
    XCTAssertEqual(form.values["profile"], .object(["age": .number(21), "city": .text("Rome")]))
    XCTAssertFalse(form.dirty)
    form.setValue("name", .text("Local"))
    form.updateValues(["id": .number(2)], keepDirty: true, keepOmitted: true)
    XCTAssertEqual(form.values, ["id": .number(2), "name": .text("")])
    XCTAssertFalse(form.dirty)
  }
  @MainActor func testValidationOwnership() async throws {
    let gate = ContractGate()
    let form = FormController(.init(defaults: ["name": .text("old"), "sibling": .text("")]))
    form.register(
      "name",
      schema: .init(custom: { value in
        if value == .text("old") {
          await gate.block()
          return "Old"
        }
        return nil
      }))
    form.register("sibling", schema: .init(required: true, messages: ["required": "Missing"]))
    let old = Task { try await form.validate() }
    await gate.wait()
    XCTAssertTrue(form.field("name").validating)
    form.setValue("name", .text("new"))
    let current = try await form.validateField("name")
    XCTAssertTrue(current)
    XCTAssertFalse(form.field("name").validating)
    gate.release()
    let valid = try await old.value
    XCTAssertFalse(valid)
    XCTAssertEqual(form.errors, ["sibling": "Missing"])
    let second = ContractGate()
    form.register(
      "name",
      schema: .init(custom: { _ in
        await second.block()
        return "Cancelled"
      }))
    let pending = Task { try await form.validateField("name") }
    await second.wait()
    form.reset()
    second.release()
    let published = try await pending.value
    XCTAssertFalse(published)
    XCTAssertTrue(form.errors.isEmpty)
    XCTAssertFalse(form.field("name").validating)
  }
  @MainActor func testSubmissionOwnership() async throws {
    let first = ContractGate()
    let second = ContractGate()
    let form = FormController(.init(defaults: ["id": .number(1)]))
    let old = Task { try await form.submit { _ in await first.block() } }
    await first.wait()
    form.setValue("draft", .text("before"))
    let newer = Task {
      try await form.submit { values in
        await second.block()
        XCTAssertEqual(values["draft"], .text("before"))
      }
    }
    await second.wait()
    form.setValue("draft", .text("after"))
    first.release()
    let oldResult = try await old.value
    XCTAssertFalse(oldResult)
    XCTAssertTrue(form.submitting)
    second.release()
    let newResult = try await newer.value
    XCTAssertTrue(newResult)
    XCTAssertFalse(form.submitting)
    let validation = ContractGate()
    form.register(
      "draft",
      schema: .init(custom: { _ in
        await validation.block()
        return nil
      }))
    let task = Task { try await form.submit { _ in XCTFail("Disposed form submitted") } }
    await validation.wait()
    form.destroy()
    validation.release()
    let result = try await task.value
    XCTAssertFalse(result)
  }
  @MainActor func testValidationSchema() async throws {
    let schemas: [(FormSchema, FormValue, String)] = [
      (.init(required: true), .array([]), "forms.required"),
      (.init(min: 2), .number(1), "forms.min"),
      (.init(max: 2), .number(3), "forms.max"),
      (.init(minLength: 2), .array([.text("a")]), "forms.minLength"),
      (.init(maxLength: 1), .text("🌱"), "forms.maxLength"),
      (.init(pattern: "^A"), .text("bad"), "forms.invalidFormat"),
      (.init(email: true), .text("bad"), "forms.invalidEmail"),
      (.init(url: true), .text("relative"), "forms.invalidUrl"),
      (.init(custom: { _ in " " }), .text("a"), "forms.invalidValue"),
    ]
    for (schema, value, expected) in schemas {
      let result = try await schema.validate(value, translate: { key, _, _ in key })
      XCTAssertEqual(result, expected)
    }
    let fallback = try await FormSchema(required: true, messages: ["required": " "]).validate(
      nil, translate: { _, _, _ in " " })
    XCTAssertEqual(fallback, "This field is required")
    let empty = try await FormSchema(minLength: 3).validate(.text(""))
    XCTAssertNil(empty)
  }
}
