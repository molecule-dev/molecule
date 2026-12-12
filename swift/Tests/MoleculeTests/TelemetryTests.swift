import Foundation
import MoleculeCore
import XCTest

private actor LogCapture {
  var logs = [Event]()
  var events = [AnalyticsCommand]()
  func append(_ event: Event) { logs.append(event) }
  func capture(_ event: AnalyticsCommand) { events.append(event) }
}
final class TelemetryTests: XCTestCase, @unchecked Sendable {
  func testLogger() async {
    let sink = LogCapture()
    let root = AppLogger("demo")
    let key = await root.pipeline.addTransport { await sink.append($0) }
    let child = root.child("db").withContext(["id": "1", "password": "private"])
    await child.debug("skip")
    await child.info("start")
    await root.pipeline.setLevel(.error)
    await child.warn("skip")
    await child.error("end")
    await root.pipeline.enable(false)
    await child.error("disabled")
    await root.pipeline.enable()
    await root.pipeline.removeTransport(key)
    await child.error("removed")
    let logs = await sink.logs
    XCTAssertEqual(logs.map(\.name), ["start", "end"])
    XCTAssertEqual(logs.first?.properties, ["logger": "demo.db", "id": "1"])
  }
  func testAnalyticsVendors() async {
    for vendor in [AnalyticsAdapter.Vendor.mixpanel, .posthog] {
      let sink = LogCapture()
      let client = AnalyticsAdapter(vendor) { await sink.capture($0) }
      await client.track("ignored")
      await client.consent(true)
      await client.identify("u", email: nil, name: "Example")
      await client.group("a", traits: ["id": "1"])
      let time = Date()
      await client.capture("action", properties: ["token": "private"], timestamp: time)
      await client.track("page_view", properties: ["path": "/settings"])
      await client.flush()
      await client.consent(false)
      await client.track("ignored")
      let events = await sink.events
      let mix = vendor == .mixpanel
      XCTAssertEqual(
        events,
        [
          .identify("u", [mix ? "$name" : "name": "Example"]), .group("company", "a", ["id": "1"]),
          .capture("action", [:], time),
          .capture(
            mix ? "Page View" : "$pageview", [mix ? "page_path" : "$pathname": "/settings"], nil),
          .flush, .reset,
        ])
    }
  }
}
