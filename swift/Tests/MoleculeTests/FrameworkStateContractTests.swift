import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

private final class StateTrace: @unchecked Sendable {
  private let lock = NSLock()
  private var events: [SocketValue] = []
  var calls: [SocketValue] { lock.withLock { events } }
  func add(_ name: String, _ args: [SocketValue]) {
    lock.withLock { events.append(.object(["name": .string(name), "args": .array(args)])) }
  }
  func returned(_ value: SocketValue = .null, method: String = "()") {
    add("=> " + method, [.object(["returned": value])])
  }
}

@MainActor final class FrameworkStateContractTests: XCTestCase {
  private typealias Renderer = FrameworkHooks.Renderer
  private typealias Step = @MainActor (FrameworkHooks) async throws -> SocketValue
  private typealias State = [String: SocketValue]
  private let initial: State = ["count": .integer(0), "name": .string("a")]
  private func environment() async throws -> FrameworkContext {
    let url = try XCTUnwrap(URL(string: "https://state.example/api"))
    let context = try FrameworkContext(
      AppRuntime(baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage()))
    await context.provide(ThemeProvider.bond, ThemeProvider())
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    await context.provide(LocaleController.bond, context.runtime.locale)
    await context.provide(AppRuntime.authKey, context.runtime.auth)
    return context
  }
  private func provider(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    try await catalog.verifyValue(
      "useStateProvider", "without a state provider", renderer: renderer, context: context,
      steps: [
        { hooks in
          do {
            _ = try await hooks.useStateProvider()
            return .null
          } catch BondRegistry.Failure.missing("state", nil) {
            return .object(["$threw": .string("Error")])
          }
        }
      ])
    let trace = StateTrace()
    await context.provide(FrameworkStateFactory.bond, FrameworkStateFactory.standard)
    var factory: (any FrameworkStateProvider)?
    let shape: SocketValue = .object(["createStore": .string("[method]")])
    try await catalog.verifyValue(
      "useStateProvider", "createStore returns a store with the state methods", renderer: renderer,
      context: context, fields: ["createStore": "method"],
      steps: [
        { hooks in
          factory = try await hooks.useStateProvider()
          return shape
        },
        { _ in
          let made = try XCTUnwrap(factory).createStore(["count": 0], name: "probe")
          let current = await made.getState()
          XCTAssertEqual(current, ["count": 0])
          var stream = await made.subscribe().makeAsyncIterator()
          let first = await stream.next()
          XCTAssertEqual(first, current)
          await made.setState(["count": 9])
          let second = await stream.next()
          XCTAssertEqual(second, ["count": 9])
          await made.destroy()
          let end = await stream.next()
          XCTAssertNil(end)
          let methods = ["getState", "setState", "subscribe", "destroy"]
          trace.returned(
            .object(Dictionary(uniqueKeysWithValues: methods.map { ($0, .string("[function]")) })),
            method: "createStore")
          return shape
        },
      ], calls: { trace.calls })
    let scope = FrameworkHooks(renderer, context: context)
    await context.provide(FrameworkStateFactory.bond, FrameworkStateFactory.history(limit: 3))
    let swapped = try await scope.useStateProvider()
    let history = try XCTUnwrap(swapped.createStore(4, name: "count") as? HistoryStore<Int>)
    await history.setState(5)
    await history.undo()
    let undone = await history.getState()
    XCTAssertEqual(undone, 4)
    await scope.unmount()
  }

  private func watch(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let cases: [(String, String, [String])] = [
      ("reads the seeded field value", "email", ["mount"]),
      ("an unregistered field watches as null", "unknown", ["mount"]),
      (
        "follows edits and a reset made through the controller", "email",
        ["mount", "b@c.d", "reset"]
      ),
      ("follows outside values applied to its pristine field", "email", ["mount", "outside"]),
      ("stops following the form after unmount", "email", ["mount", "x@y.z", "unmount", "late"]),
    ]
    XCTAssertEqual(Set(cases.map { $0.0 }), Set(try XCTUnwrap(catalog.cases["useWatch"]).keys))
    for (name, key, inputs) in cases {
      let form = FormController(.init(defaults: ["email": .text("a@b.c")]))
      form.register("email")
      var watch: FrameworkField?
      let steps: [Step] = inputs.map { input in
        { hooks in
          switch input {
          case "mount": watch = try await hooks.useWatch(form, key)
          case "reset": form.reset()
          case "outside": form.updateValues(["email": .text("srv@x.y")], keepDirty: true)
          case "unmount": await hooks.unmount()
          default: form.setValue(key, .text(input))
          }
          let field = try XCTUnwrap(watch)
          if !hooks.mounted { XCTAssertEqual(field.value, .text("x@y.z")) }
          return field.value?.text.map(SocketValue.string) ?? .null
        }
      }
      try await catalog.verifyValue(
        "useWatch", name, renderer: renderer, context: context,
        listeners: { ["async.forms": form.observerCount] }, steps: steps)
    }
  }

  /// StateStore removes an AsyncStream subscription on its actor after
  /// cancellation. Wait for that handoff, reporting the real remaining count.
  private func remaining(_ source: StateStore<State>) async -> Int {
    let end = ContinuousClock.now.advanced(by: .seconds(2))
    while await source.observerCount > 0 && ContinuousClock.now < end { await Task.yield() }
    return await source.observerCount
  }
  private enum Event {
    case mount
    case write(State)
    case replace, unmount
  }
  private func stores(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let cases: [(String, [Event])] = [
      ("reads the initial state", [.mount]),
      (
        "an outside write updates the subscribed value",
        [
          .mount, .write(["count": .integer(1)]), .write(["name": .string("b")]),
          .write(["count": .integer(2), "name": .string("c")]),
        ]
      ),
      (
        "unmount removes the subscription",
        [.mount, .write(["count": .integer(1)]), .unmount, .write(["count": .integer(2)])]
      ),
      ("switching stores reads the new store", [.mount, .replace]),
      ("without a state provider", [.mount]),
    ]
    for (name, events) in cases {
      let source = StateStore(initial)
      let other = StateStore<State>(["count": .integer(9)])
      var binding: FrameworkStore<State, State>?
      var swapped = false
      let steps: [Step] = events.map { event in
        { hooks in
          switch event {
          case .mount: binding = try await hooks.useStore(source)
          case .write(let patch):
            let target = await source.getState().merging(patch) { _, new in new }
            await source.patch(patch)
            if hooks.mounted {
              let deadline = ContinuousClock.now.advanced(by: .seconds(2))
              while binding?.value != target && ContinuousClock.now < deadline {
                await Task.yield()
              }
            }
          case .replace:
            try await XCTUnwrap(binding).attach(other)
            swapped = true
          case .unmount: await hooks.unmount()
          }
          let projection = try XCTUnwrap(binding)
          XCTAssertEqual(projection.mounted, hooks.mounted)
          if !hooks.mounted { XCTAssertEqual(projection.value["count"], .integer(1)) }
          var state = projection.value
          if state["name"] == nil { state["name"] = .null }
          return .object(state)
        }
      }
      try await catalog.verifyValue(
        "useStore", name, renderer: renderer, context: context,
        fields: ["count": "value", "name": "value"],
        listeners: {
          var counts = ["core.counter": await self.remaining(source)]
          if swapped { counts["core.other"] = await self.remaining(other) }
          return counts
        }, steps: steps)
    }
    // Swift observation memoizes each projection. Test the native callback
    // inputs, revision count and equality behavior directly.
    let scope = FrameworkHooks(renderer, context: context)
    let source = StateStore(initial)
    let trace = StateTrace()
    let slice = try await scope.useStore(
      source,
      selector: { state -> State in
        trace.add("select", [.object(state)])
        return ["n": state["count"] ?? .null]
      },
      equality: { a, b in
        trace.add("equal", [.object(a), .object(b)])
        return a == b
      })
    XCTAssertEqual(slice.value, ["n": .integer(0)])
    let before = trace.calls.count
    await source.patch(["name": .string("b")])
    let end = ContinuousClock.now.advanced(by: .seconds(2))
    while trace.calls.count < before + 2 && ContinuousClock.now < end { await Task.yield() }
    XCTAssertEqual(slice.revision, 0)
    await source.patch(["count": .integer(1)])
    while slice.revision == 0 && ContinuousClock.now < end { await Task.yield() }
    XCTAssertEqual(slice.revision, 1)
    XCTAssertEqual(slice.value, ["n": .integer(1)])
    let expected = StateTrace()
    let zero: SocketValue = .object(["n": .integer(0)])
    for item in [
      initial, initial, ["count": .integer(0), "name": .string("b")],
      ["count": .integer(1), "name": .string("b")],
    ] {
      let first = expected.calls.isEmpty
      expected.add("select", [.object(item)])
      if !first { expected.add("equal", [zero, .object(["n": item["count"] ?? .null])]) }
    }
    XCTAssertEqual(trace.calls, expected.calls)
    await scope.unmount()
    let live = await remaining(source)
    XCTAssertEqual(live, 0)
    let selectedScope = FrameworkHooks(renderer, context: context)
    let counter = StateStore(initial)
    let inputs = StateTrace()
    let selected = try await selectedScope.useStore(
      counter,
      selector: { state -> SocketValue in
        inputs.add("core.selectCount", [.object(state)])
        return state["count"] ?? .null
      }, equality: { $0 == $1 })
    XCTAssertEqual(selected.value, .integer(0))
    let comparison = StateTrace()
    let whole = try await selectedScope.useStore(
      counter,
      equality: { left, right in
        comparison.add("core.shallowEqual", [.object(left), .object(right)])
        return left == right
      })
    await counter.patch(["count": .integer(5)])
    let timeout = ContinuousClock.now.advanced(by: .seconds(2))
    while (selected.revision != 1 || whole.revision != 1) && ContinuousClock.now < timeout {
      await Task.yield()
    }
    let next: State = ["count": .integer(5), "name": .string("a")]
    XCTAssertEqual(selected.value, .integer(5))
    XCTAssertEqual(whole.value, next)
    let expectedCalls = StateTrace()
    for state in [initial, initial, next] {
      expectedCalls.add("core.selectCount", [.object(state)])
    }
    XCTAssertEqual(inputs.calls, expectedCalls.calls)
    let expectedComparisons = StateTrace()
    for state in [initial, next] {
      expectedComparisons.add("core.shallowEqual", [.object(initial), .object(state)])
    }
    XCTAssertEqual(comparison.calls, expectedComparisons.calls)
    await selectedScope.unmount()
    let observers = await remaining(counter)
    XCTAssertEqual(observers, 0)
  }
  private enum Mutation {
    case mount
    case patch(State)
    case bump
    case external(Int64)
    case increment(Int64)
    case label(String)
  }
  private func setters(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let plans: [(String, String, [Mutation])] = [
      (
        "useSetStore", "sets state through the store",
        [
          .mount, .patch(["count": .integer(3)]),
          .patch(["count": .integer(4), "name": .string("b")]),
        ]
      ),
      ("useSetStore", "a functional updater receives the current state", [.mount, .bump]),
      ("useSetStore", "without a state provider", [.mount]),
      (
        "useStoreAction", "runs the action with the store setState and getState",
        [.mount, .increment(5)]
      ),
      (
        "useStoreAction", "the action reads fresh state on every call",
        [.mount, .increment(2), .external(10), .increment(3)]
      ),
      (
        "useStoreAction", "the action's return value reaches the caller",
        [.mount, .label("n"), .external(7), .label("n")]
      ),
      ("useStoreAction", "without a state provider", [.mount]),
    ]
    for (component, name, events) in plans {
      let source = StateStore(initial)
      let trace = StateTrace()
      var setter: FrameworkSetStore<State>?
      var increment: (@MainActor (Int64) async throws -> Void)?
      var label: (@MainActor (String) async throws -> String)?
      let steps: [Step] = events.map { event in
        { hooks in
          switch event {
          case .mount:
            if component == "useSetStore" {
              setter = try hooks.useSetStore(source)
            } else {
              increment = try hooks.useStoreAction(source) { set, get, amount in
                trace.add("core.increment", [.integer(amount)])
                guard case .integer(let count) = await get()["count"] else {
                  return XCTFail("missing count")
                }
                let patch: State = ["count": .integer(count + amount)]
                trace.add("core.counter.setState", [.object(patch)])
                await set(patch)
                let actual = await get()
                XCTAssertEqual(actual["count"], .integer(count + amount))
                XCTAssertEqual(actual["name"], .string("a"))
              }
              label = try hooks.useStoreAction(source) { _, get, prefix in
                trace.add("core.label", [.string(prefix)])
                guard case .integer(let count) = await get()["count"] else {
                  throw CancellationError()
                }
                return "\(prefix)-\(count)"
              }
            }
          case .patch(let partial):
            let target = await source.getState().merging(partial) { _, next in next }
            trace.add("core.counter.setState", [.object(partial)])
            let apply = try XCTUnwrap(setter)
            await apply(partial)
            let result = await source.getState()
            XCTAssertEqual(result, target)
            trace.returned()
          case .bump:
            let apply = try XCTUnwrap(setter)
            trace.add("core.counter.setState", [.string("[function]")])
            await apply { current -> State in
              trace.add("bump", [.object(current)])
              return ["count": .integer(9)]
            }
            let result = await source.getState()
            XCTAssertEqual(result, ["count": .integer(9), "name": .string("a")])
            trace.returned()
          case .external(let amount): await source.patch(["count": .integer(amount)])
          case .increment(let amount):
            try await XCTUnwrap(increment)(amount)
            trace.returned()
          case .label(let prefix):
            let result = try await XCTUnwrap(label)(prefix)
            trace.returned(.string(result))
          }
          return .string("[function]")
        }
      }
      try await catalog.verifyValue(
        component, name, renderer: renderer, context: context, kind: "function",
        listeners: { ["core.counter": await source.observerCount] }, steps: steps,
        calls: { trace.calls })
    }
  }

  private struct SaveError: LocalizedError {
    var errorDescription: String? { "save failed" }
  }
  @MainActor private final class Server {
    let trace = StateTrace()
    var active: CheckedContinuation<Bool, Error>?
    func save(_ value: Bool) async throws -> Bool {
      XCTAssertNil(active)
      trace.add("save", [.bool(value)])
      return try await withCheckedThrowingContinuation { active = $0 }
    }
    func waitForSave() async throws {
      let end = ContinuousClock.now.advanced(by: .seconds(2))
      while active == nil && ContinuousClock.now < end { await Task.yield() }
      _ = try XCTUnwrap(active)
    }
    func finish(_ result: Result<Bool, Error>) throws {
      let request = try XCTUnwrap(active)
      active = nil
      request.resume(with: result)
    }
  }
  private enum ToggleEvent {
    case mount(Bool)
    case stable, tap
    case accept(Bool)
    case immediate(Bool)
    case outside(Bool)
    case fail
  }
  private func toggles(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let cases: [(String, [ToggleEvent])] = [
      ("shows the server value until it is toggled", [.mount(false)]),
      (
        "toggle shows the flipped value at once and saves the desired value",
        [.mount(false), .immediate(true)]
      ),
      (
        "the server's confirmed value replaces the shown value", [.mount(false), .immediate(false)]
      ),
      ("a rejected save rolls back and reports the failure", [.mount(true), .fail]),
      (
        "toggles during a save coalesce to the newest desired value",
        [.mount(false), .tap, .tap, .tap, .accept(true)]
      ),
      (
        "a toggle back during a save is saved after it",
        [.mount(false), .tap, .tap, .accept(true), .accept(false)]
      ),
      (
        "toggle is the same function on every render",
        [.mount(false), .stable, .immediate(true), .stable]
      ),
      (
        "an outside value during a save does not flip the shown value",
        [.mount(false), .tap, .accept(true), .tap, .outside(true), .accept(false)]
      ),
      (
        "an outside value after a save becomes the shown value",
        [.mount(false), .immediate(true), .outside(true), .outside(false)]
      ),
    ]
    let fields = ["error": "value", "value": "value", "pending": "value", "toggle": "method"]
    XCTAssertEqual(
      Set(cases.map { $0.0 }), Set(try XCTUnwrap(catalog.cases["useOptimisticToggle"]).keys))
    for (name, events) in cases {
      let server = Server()
      var state: FrameworkOptimisticToggle?
      var prior: FrameworkOptimisticToggle.Action?
      let steps: [Step] = events.map { event in
        { hooks in
          if case .mount(let value) = event {
            state = try await hooks.useOptimisticToggle(
              value,
              onError: { error, restored in
                server.trace.add(
                  "saveError",
                  [
                    .object([
                      "$error": .string(error.localizedDescription), "name": .string("Error"),
                    ]), .bool(restored),
                  ])
              }, commit: { try await server.save($0) })
          }
          let control = try XCTUnwrap(state)
          switch event {
          case .mount: break
          case .stable:
            let status = prior == nil ? "first" : prior === control.toggle ? "same" : "different"
            server.trace.add("stable", [.object(["toggle": .string(status)])])
            prior = control.toggle
          case .tap, .immediate, .fail:
            let original = control.value
            control.toggle()
            XCTAssertEqual(control.value, !original)
            XCTAssertTrue(control.pending)
            try await server.waitForSave()
            server.trace.returned(method: "toggle")
            if case .immediate(let result) = event {
              try server.finish(.success(result))
              await control.settleCurrent()
            }
            if case .fail = event {
              try server.finish(.failure(SaveError()))
              await control.settleCurrent()
            }
          case .outside(let value): control.receive(value)
          case .accept(let value):
            try server.finish(.success(value))
            await control.settleCurrent()
            if control.pending { try await server.waitForSave() }
          }
          let error: SocketValue =
            control.error.map {
              .object(["$error": .string($0.localizedDescription), "name": .string("Error")])
            } ?? .null
          return .object([
            "error": error, "value": .bool(control.value), "pending": .bool(control.pending),
            "toggle": .string("[method]"),
          ])
        }
      }
      try await catalog.verifyValue(
        "useOptimisticToggle", name, renderer: renderer, context: context, fields: fields,
        steps: steps, calls: { server.trace.calls })
      XCTAssertNil(server.active)
      let value = state?.value
      state?.toggle()
      XCTAssertEqual(value, state?.value)
    }
    let scope = FrameworkHooks(renderer, context: context)
    let stale = Server()
    let toggle = try await scope.useOptimisticToggle(
      false,
      onError: { _, _ in
        XCTFail("obsolete failure reached the consumer")
      }, commit: { try await stale.save($0) })
    toggle.toggle()
    try await stale.waitForSave()
    toggle.toggle()
    try stale.finish(.failure(SaveError()))
    await toggle.settleCurrent()
    XCTAssertFalse(toggle.value)
    XCTAssertFalse(toggle.pending)
    XCTAssertNil(toggle.error)
    await scope.unmount()
  }
  private func compare(_ renderer: Renderer) async throws {
    let catalog = try loadBindingReference()
    let context = try await environment()
    try await stores(catalog, renderer, context)
    try await setters(catalog, renderer, context)
    try await watch(catalog, renderer, context)
    try await toggles(catalog, renderer, context)
    try await provider(catalog, renderer, context)
  }
  func testReactStateContracts() async throws { try await compare(.react) }
  func testReactNativeStateContracts() async throws { try await compare(.reactNative) }
  func testAngularStateContracts() async throws { try await compare(.angular) }
  func testVueStateContracts() async throws { try await compare(.vue) }
  func testSolidStateContracts() async throws { try await compare(.solid) }
  func testSvelteStateContracts() async throws { try await compare(.svelte) }
}
