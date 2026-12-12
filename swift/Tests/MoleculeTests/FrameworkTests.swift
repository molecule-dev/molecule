import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

@MainActor final class FrameworkTests: XCTestCase {
  private struct Counter: Sendable, Equatable {
    var count: Int, name: String
    init(_ count: Int, _ name: String = "a") {
      self.count = count
      self.name = name
    }
  }
  private func context() throws -> FrameworkContext {
    let url = try XCTUnwrap(URL(string: "https://example.test/api"))
    return try .init(
      AppRuntime(baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage()))
  }
  func testReact() async throws {
    let scope = try context()
    let source = StateStore(Counter(0))
    let hooks = ReactBindings(scope)
    XCTAssertEqual(scope.session, .loading)
    do {
      _ = try await scope.state()
      XCTFail("Missing provider")
    } catch BondRegistry.Failure.missing("state", nil) {}
    let binding = await hooks.useStore(source, selector: { $0.count })
    XCTAssertEqual(binding.value, 0)
    var iterator = binding.updates().makeAsyncIterator()
    let initial = await iterator.next()
    XCTAssertEqual(initial, 0)
    await source.setState(.init(0, "b"))
    await binding.update { .init($0.count + 5, $0.name) }
    let value = await iterator.next()
    XCTAssertEqual(value, 5)
    XCTAssertEqual(binding.revision, 1)
    let label = await binding.action { store in
      let snapshot = await store.getState()
      return snapshot.name + String(snapshot.count)
    }
    XCTAssertEqual(label, "b5")
    try await scope.runtime.start()
    XCTAssertEqual(scope.session, .unauthenticated)
    let state = try await scope.state()
    XCTAssertTrue(state === scope.runtime.state)
    let stored = try await hooks.useStorage("count", default: 2)
    try await stored.update { $0 + 8 }
    let peer = try await hooks.useStorage("count", default: 0)
    XCTAssertEqual(peer.value, 10)
    try await stored.remove()
    XCTAssertEqual(stored.value, 2)
    try await peer.refresh()
    XCTAssertEqual(peer.value, 0)
    let form = hooks.useForm(["email": [.required("required"), .email("email")]])
    XCTAssertTrue(form.errors.isEmpty)
    let invalid = await form.submit { _ in XCTFail("No submit on invalid form") }
    XCTAssertFalse(invalid)
    XCTAssertEqual(form.errors, ["email": "required"])
    form.set("email", "me@example.test")
    let valid = await form.submit { values in XCTAssertEqual(values["email"], "me@example.test") }
    XCTAssertTrue(valid)
    let promise = hooks.usePromise(2)
    await promise.run { throw URLError(.timedOut) }
    XCTAssertNotNil(promise.error)
    XCTAssertEqual(promise.data, 2)
    await promise.run { 5 }
    XCTAssertNil(promise.error)
    XCTAssertEqual(promise.data, 5)
    hooks.unmount()
    XCTAssertFalse(binding.mounted)
    XCTAssertEqual(binding.subscriberCount, 0)
    let end = await iterator.next()
    XCTAssertNil(end)
    await source.setState(.init(6))
    XCTAssertEqual(binding.value, 5)
    await scope.runtime.stop()
  }
  func testNativeBackHandlerLifecycle() throws {
    let adapter = try ReactNativeBindings(context())
    let window = adapter.window
    var calls: [Int] = []
    let first = window.onBack {
      calls.append(1)
      return true
    }
    let second = window.onBack(enabled: false) {
      calls.append(2)
      return false
    }
    window.replaceBackHandler(second) {
      calls.append(3)
      return false
    }
    XCTAssertTrue(window.back())
    XCTAssertEqual(calls, [3, 1])
    window.replaceBackHandler(first, enabled: false) {
      calls.append(4)
      return true
    }
    XCTAssertFalse(window.back())
    window.replaceBackHandler(first) {
      window.remove(second)
      calls.append(5)
      return false
    }
    XCTAssertFalse(window.back())
    XCTAssertEqual(calls, [3, 1, 3, 5])
    adapter.unmount()
    XCTAssertFalse(window.back())
    XCTAssertEqual(calls.count, 4)
  }
  func testReactNative() async throws {
    let adapter = try ReactNativeBindings(context())
    let window = adapter.window
    XCTAssertTrue(window.isActive)
    XCTAssertEqual(window.safeArea, .init())
    window.setPhase(.background)
    XCTAssertFalse(window.isActive)
    window.setPhase(.inactive)
    XCTAssertFalse(window.isActive)
    window.keyboard(280)
    XCTAssertEqual(window.keyboardHeight, 280)
    XCTAssertTrue(window.keyboardVisible)
    window.keyboard(-100)
    XCTAssertFalse(window.keyboardVisible)
    window.insets(.init(top: 44, right: 3, bottom: 16, left: 2))
    XCTAssertEqual(window.safeArea.bottom, 16)
    var calls = [Int]()
    window.onBack {
      calls.append(1)
      return true
    }
    window.onBack(enabled: false) {
      calls.append(2)
      return true
    }
    window.onBack {
      calls.append(3)
      return false
    }
    let top = window.onBack {
      calls.append(4)
      return true
    }
    XCTAssertTrue(window.back())
    XCTAssertEqual(calls, [4])
    window.remove(top)
    XCTAssertTrue(window.back())
    XCTAssertEqual(calls, [4, 3, 1])
    let binding = await adapter.useStore(StateStore(1))
    adapter.unmount()
    XCTAssertFalse(binding.mounted)
    XCTAssertFalse(window.back())
    XCTAssertEqual(window.safeArea, .init())
  }
  func testAngular() async throws {
    let scope = try context()
    let service = AngularBindings(scope)
    let source = StateStore(Counter(0))
    let token = Bond<Int>("test")
    await scope.provide(token, 10, name: "primary")
    let result = try await service.inject(token, name: "primary")
    XCTAssertEqual(result, 10)
    let primary = await service.observe(source)
    let secondary = await service.observe(source)
    XCTAssertTrue(primary === secondary)
    XCTAssertEqual(service.serviceCount, 1)
    let stream = await service.select(source, selector: { $0.count })
    var iterator = stream.makeAsyncIterator()
    let initial = await iterator.next()
    XCTAssertEqual(initial, 0)
    await source.setState(.init(0, "changed"))
    await source.setState(.init(3, "changed"))
    let count = await iterator.next()
    XCTAssertEqual(count, 3)
    XCTAssertEqual(primary.value.name, "changed")
    service.destroy()
    let done = await iterator.next()
    XCTAssertNil(done)
    XCTAssertFalse(primary.mounted)
    XCTAssertEqual(service.serviceCount, 0)
  }
  func testVue() async throws {
    let parent = try VueBindings(context())
    let token = Bond<String>("example")
    await parent.context.provide(token, "root")
    let plugin = await parent.provide(token, "child")
    let root = try await parent.context.require(token)
    let child = try await plugin.context.require(token)
    XCTAssertEqual(root, "root")
    XCTAssertEqual(child, "child")
    let initial = StateStore(Counter(1))
    let other = StateStore(Counter(9))
    let ref = await plugin.useStore(initial, selector: { $0.count })
    let doubled = ref.computed { $0 * 2 }
    XCTAssertEqual(doubled(), 2)
    var watcher = ref.watch().makeAsyncIterator()
    let mounted = await watcher.next()
    XCTAssertEqual(mounted, 1)
    await ref.replace(other)
    XCTAssertEqual(doubled(), 18)
    let swapped = await watcher.next()
    XCTAssertEqual(swapped, 9)
    await initial.setState(.init(100))
    await ref.options(selector: { $0.count + 1 })
    let changed = await watcher.next()
    XCTAssertEqual(changed, 10)
    XCTAssertEqual(doubled(), 20)
    ref.unmount()
    let end = await watcher.next()
    XCTAssertNil(end)
  }
  func testSolid() async throws {
    let adapter = try SolidBindings(context())
    let first = StateStore(Counter(1))
    let second = StateStore(Counter(5))
    final class Inputs {
      var source: StateStore<Counter>, factor = 1
      init(_ source: StateStore<Counter>) { self.source = source }
    }
    let inputs = Inputs(first)
    let signal = await adapter.signal(
      source: { inputs.source },
      select: {
        let factor = inputs.factor
        return { counter in counter.count * factor }
      })
    XCTAssertEqual(signal(), 1)
    inputs.source = second
    inputs.factor = 2
    await signal.refresh()
    XCTAssertEqual(signal(), 10)
    var events = signal.effects().makeAsyncIterator()
    let mounted = await events.next()
    XCTAssertEqual(mounted, 10)
    await first.setState(.init(20))
    await signal.set(.init(7))
    let change = await events.next()
    XCTAssertEqual(change, 14)
    XCTAssertEqual(signal(), 14)
    signal.dispose()
    let end = await events.next()
    XCTAssertNil(end)
  }
  func testSvelte() async throws {
    let adapter = try SvelteBindings(context())
    let source = StateStore(Counter(0))
    let readable = adapter.readable(source).derived { $0.count }
    await source.setState(.init(5))
    var iterator = await readable.subscribe().makeAsyncIterator()
    let initial = await iterator.next()
    XCTAssertEqual(initial, 5)
    let action = adapter.action(source) { store, increment in
      await store.update { Counter($0.count + increment, $0.name) }
      return await store.getState().count
    }
    let updated = try await action(2)
    XCTAssertEqual(updated, 7)
    let next = await iterator.next()
    XCTAssertEqual(next, 7)
    await source.setState(.init(7, "b"))
    let fresh = try await action(3)
    XCTAssertEqual(fresh, 10)
    let changed = await iterator.next()
    XCTAssertEqual(changed, 10)
    await source.destroy()
    let end = await iterator.next()
    XCTAssertNil(end)
  }
  func testFrameworkConformance() async throws {
    typealias Script = FrameworkConformance<Int>
    let source = StateStore(1)
    let replacement = StateStore(9)
    let script = Script([.mount, .write(3), .select(1), .unmount, .write(6), .mount, .unmount])
    var binding: FrameworkStore<Int, Int>?
    var events: AsyncStream<Int>?
    var current = source
    let actual = await script.record(
      apply: { step in
        switch step {
        case .mount:
          binding = await FrameworkStore.mount(current, select: { $0 })
          events = binding?.updates()
        case .unmount:
          binding?.unmount()
          events = nil
        case .write(let value):
          await current.setState(value)
          if binding?.mounted == true, let events {
            for await delivered in events where delivered == value { break }
          }
        case .select(let index):
          current = index == 0 ? source : replacement
          await binding?.attach(current)
        }
      },
      read: {
        .init(
          binding?.mounted == true ? binding?.value : nil, listeners: binding?.subscriberCount ?? 0)
      })
    let expected: [Script.Snapshot] = [
      .init(1, listeners: 1), .init(3, listeners: 1), .init(9, listeners: 1),
      .init(nil, listeners: 0), .init(nil, listeners: 0), .init(6, listeners: 1),
      .init(nil, listeners: 0),
    ]
    try script.verify(actual, against: expected)
    var wrong = actual
    wrong[3] = .init(nil, listeners: 1)
    XCTAssertThrowsError(try script.verify(wrong, against: expected)) { error in
      XCTAssertEqual((error as? Script.Mismatch)?.index, 3)
    }
    XCTAssertThrowsError(try script.verify(Array(actual.dropLast()), against: expected))
    for phase in FrameworkContext.Session.allCases {
      let rendered = phase.render(children: { "Page content" }, fallback: { "Restoring session" })
      XCTAssertEqual(rendered, phase == .loading ? "Restoring session" : "Page content")
    }
    let root = try context()
    let start = try XCTUnwrap(Navigation.Location("/start"))
    let router = StateStore(Navigation(start))
    await root.provide(AppRuntime.routerKey, router)
    let link = FrameworkLink("/settings/42?tab=billing#plan")
    XCTAssertFalse(link.handles(modified: true))
    XCTAssertFalse(link.handles(button: 1))
    XCTAssertFalse(link.handles(target: "_blank"))
    XCTAssertFalse(link.handles(download: true))
    XCTAssertFalse(FrameworkLink("https://example.test").handles())
    XCTAssertFalse(FrameworkLink("//example.test").handles())
    XCTAssertEqual(link.href(basePath: "/base/"), "/base/settings/42?tab=billing#plan")
    let prevented = try await link.follow(root, prevented: true)
    XCTAssertFalse(prevented)
    let handled = try await link.follow(root)
    XCTAssertTrue(handled)
    let route = await router.getState().current
    XCTAssertEqual(route.fragment, "plan")
    XCTAssertEqual(route.query, ["tab": ["billing"]])
    let params = try await root.match("/settings/:id")
    XCTAssertEqual(params, ["id": "42"])
    try await root.navigate("/replaced", replace: true)
    try await root.back()
    let previous = await router.getState().current
    XCTAssertEqual(previous.path, "/start")
    try await root.forward()
    let forward = await router.getState().current
    XCTAssertEqual(forward.path, "/replaced")
  }
  #if canImport(SwiftUI)
    func testFrameworkViews() async throws {
      let scope = try context()
      let native = ReactNativeBindings(scope)
      let store = await native.useStore(StateStore(1))
      let root = MoleculeNativeHost(native) {
        MoleculeSessionReady(
          fallback: { Text("Loading") },
          content: { MoleculeStoreView(store) { value in Text(String(value)) } })
      }
      _ = root.body
      native.unmount()
    }
  #endif
}
