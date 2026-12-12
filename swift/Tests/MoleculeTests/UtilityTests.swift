import Foundation
import MoleculeCore
import XCTest

private actor UtilityLog {
  var values: [Int] = []
  private var count = 0
  private var released = false
  private var blocked: [CheckedContinuation<Void, Never>] = []
  func append(_ value: Int) { values.append(value) }
  func next() -> Int {
    count += 1
    return count
  }
  func wait() async { if !released { await withCheckedContinuation { blocked.append($0) } } }
  func release() {
    released = true
    for waiter in blocked { waiter.resume() }
    blocked = []
  }
}

final class UtilityTests: XCTestCase {
  private typealias U = MoleculeUtilities

  func testUtilities() throws {
    let options = U.AlphanumericOptions(
      allowSpaces: true, allowDashes: true, allowUnderscores: true, minLength: 3, maxLength: 8)
    XCTAssertTrue(U.isAlphanumeric("a-1 b_c", options: options))
    XCTAssertFalse(U.isAlphanumeric("ab", options: options))
    XCTAssertFalse(U.isAlphanumeric("abcdefghi", options: options))
    XCTAssertFalse(U.isAlphanumeric("abc", options: .init(minLength: 4, maxLength: 2)))
    XCTAssertFalse(U.isAlphanumeric("abc", options: .init(minLength: -1)))
    XCTAssertFalse(U.isAlphanumeric("café"))
    XCTAssertEqual(U.alphanumeric("a@b! 1_-?", options: options), "ab 1_-")
    XCTAssertEqual(U.truncate("abcdef", maxLength: 2), "..")
    XCTAssertEqual(U.truncate("a🌱bcd", maxLength: 3, suffix: "…"), "a🌱…")
    XCTAssertEqual(U.toTitleCase("the  QUICK brown"), "The  Quick Brown")
    XCTAssertEqual(U.toKebabCase("SomePage __ exampleName"), "some-page-example-name")
    XCTAssertEqual(U.toCamelCase("Some-page__  title_"), "somePageTitle")
    XCTAssertTrue(U.isEmail("a.b+tag@office.example"))
    XCTAssertFalse(U.isEmail("a@-office.example"))
    XCTAssertFalse(U.isEmail("a@" + String(repeating: "a", count: 64) + ".test"))
    XCTAssertTrue(U.isURL("ftp://files.example"))
    XCTAssertFalse(U.isURL("files.example/path"))
    XCTAssertEqual(U.randomString(length: 4, charset: "x"), "xxxx")
    XCTAssertEqual(U.randomString(length: 2, charset: ""), "")
    XCTAssertTrue(U.isAlphanumeric(U.randomString(), options: .init(minLength: 16, maxLength: 16)))
    XCTAssertNotNil(
      U.uuid().wholeMatch(of: /[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/)
    )
    let bytes = Data([251, 255])
    XCTAssertEqual(U.uint8ArrayToURLBase64(bytes), "-_8")
    XCTAssertEqual(U.urlBase64ToUint8Array("-_8"), bytes)
    XCTAssertNil(U.urlBase64ToUint8Array("x"))
    let data = Data(UInt8.min...UInt8.max)
    XCTAssertEqual(U.urlBase64ToUint8Array(U.uint8ArrayToURLBase64(data)), data)
  }

  func testFormatAndRelativeTime() {
    let now = Date(timeIntervalSince1970: 3600)
    XCTAssertEqual(U.timeAgo(0, now: now), "1 hour ago")
    XCTAssertEqual(U.timeAgo("1970-01-01T00:00:00Z", now: now, abbreviate: true), "1h ago")
    XCTAssertEqual(U.timeAgo("invalid", now: now, invalidFallback: "unknown"), "unknown")
    XCTAssertEqual(U.timeAgo(Double.infinity, now: now), "")
    XCTAssertEqual(U.timeAgo(now.addingTimeInterval(30), now: now), "just now")
    XCTAssertEqual(U.timeAgo(now.addingTimeInterval(-90), now: now), "2 minutes ago")
    XCTAssertEqual(U.timeAgo(now.addingTimeInterval(-31_557_600), now: now), "1 year ago")
    XCTAssertEqual(U.getHumanFileSize(.nan), "0 B")
    XCTAssertEqual(U.getHumanFileSize(0.5), "0.5 B")
    XCTAssertEqual(U.getHumanFileSize(-1536), "-1.5 KB")
    XCTAssertEqual(U.getHumanFileSize(1536, decimals: 0), "2 KB")
    XCTAssertEqual(U.getHumanFileSize(1024, decimals: 150), "1 KB")
    XCTAssertEqual(U.getHumanFileSize(1_099_511_627_776), "1 TB")
    XCTAssertEqual(U.formatNumber(12345.6789), "12,345.679")
    XCTAssertEqual(U.formatNumber(12345.67, locale: "de-DE"), "12.345,67")
    XCTAssertEqual(U.formatPercent(0.1234, decimals: 2), "12.34%")
    XCTAssertEqual(U.formatPercent(-0.1), "-10%")
    XCTAssertEqual(U.formatCurrency(3.2), "$3.20")
    XCTAssertEqual(U.formatCurrency(.infinity), "")
  }
  func testErrorTranslation() {
    XCTAssertEqual(U.defaultErrorMessages.count, 8)
    XCTAssertEqual(U.getErrorMessage(.text("plain")), "plain")
    XCTAssertEqual(U.getErrorMessage(.text("OTHER"), custom: ["OTHER": "Detail"]), "Detail")
    XCTAssertEqual(
      U.getErrorMessage(
        .response(code: "TIMEOUT", message: "ignored", error: nil), custom: ["TIMEOUT": "Wait"]),
      "Wait")
    XCTAssertEqual(
      U.getErrorMessage(.response(code: "X", message: nil, error: "Fallback")), "Fallback")
    let translated = U.getErrorMessage(
      .named("TypeError", message: "failed to fetch"), custom: ["NETWORK_ERROR": "Disconnected"],
      translate: { key, fallback in key + " " + fallback })
    XCTAssertEqual(translated, "error.networkError Disconnected")
    XCTAssertEqual(U.getErrorMessage(URLError(.timedOut), custom: ["TIMEOUT": "Time"]), "Time")
    XCTAssertEqual(U.getErrorMessage(.unknown, custom: ["UNKNOWN": "Other"]), "Other")
  }
  @MainActor func testLinksAndClipboard() async throws {
    let url = try XCTUnwrap(URL(string: "https://site.example/app/"))
    let query = U.toQueryString([
      .init(name: "tag", value: "a+b"), .init(name: "tag", value: "a b&~"),
      .init(name: "empty", value: ""), .init(name: "missing", value: nil),
    ])
    XCTAssertEqual(query, "?tag=a%2Bb&tag=a+b%26%7E&empty=")
    XCTAssertEqual(
      U.parseQueryString(query + "&__proto__=x&flag"),
      ["tag": ["a+b", "a b&~"], "empty": [""], "flag": [""]])
    XCTAssertEqual(U.parseQueryString("constructor=y&constructor=z"), ["constructor": ["y", "z"]])
    XCTAssertTrue(U.isInternalURL("https://SITE.example:443/a", origin: url))
    for href in [
      "//other.example", "/\\other.example", "https://site.example:8080", "http://site.example",
      "javascript:alert(1)", "data:text/html,test",
    ] {
      XCTAssertFalse(U.isInternalURL(href, origin: url))
    }
    var path: String?
    XCTAssertFalse(U.handleAnchorClick("/a", origin: url, modified: true) { path = $0 })
    XCTAssertNil(path)
    XCTAssertTrue(U.handleAnchorClick("/b", origin: url) { path = $0 })
    XCTAssertEqual(path, "/b")
    var opened: URL?
    let denied = await U.openURL("file:///tmp/no", relativeTo: url) {
      opened = $0
      return true
    }
    XCTAssertFalse(denied)
    XCTAssertNil(opened)
    let success = await U.openURL("home", relativeTo: url) {
      opened = $0
      return true
    }
    XCTAssertTrue(success)
    XCTAssertEqual(opened?.absoluteString, "https://site.example/app/home")
    var clipboard: String?
    XCTAssertTrue(
      U.copyToClipboard("example") {
        clipboard = $0
        return true
      })
    XCTAssertEqual(U.readFromClipboard { clipboard }, "example")
    XCTAssertFalse(U.copyToClipboard("skip") { _ in throw URLError(.unsupportedURL) })
    XCTAssertNil(U.readFromClipboard { throw URLError(.unsupportedURL) })
  }
  @MainActor func testRetryDebounceThrottle() async throws {
    let delays = UtilityLog()
    let result = try await U.retry(
      maxAttempts: 4, initialDelay: 10, maxDelay: 15, sleeper: { await delays.append($0) },
      { () async throws -> Int in
        let n = await delays.next()
        guard n == 4 else { throw URLError(.networkConnectionLost) }
        return n
      })
    let times = await delays.values
    XCTAssertEqual(result, 4)
    XCTAssertEqual(times, [10, 15, 15])
    let attempts = UtilityLog()
    do {
      let _: Int = try await U.retry(maxAttempts: 2, initialDelay: 0) {
        throw U.CaptionFailure.status(await attempts.next())
      }
      XCTFail("Expected last failure")
    } catch { XCTAssertEqual(error as? U.CaptionFailure, .status(2)) }
    do {
      let _: Int = try await U.retry(
        sleeper: { _ in XCTFail("Cancellation must not retry") }, { throw CancellationError() })
      XCTFail("Expected cancellation")
    } catch { XCTAssertTrue(error is CancellationError) }
    let received = UtilityLog()
    let debounce = U.Debounce<Int>(
      delay: .seconds(2),
      sleeper: { delay in
        XCTAssertEqual(delay, .seconds(2))
        await received.wait()
      }, action: { await received.append($0) })
    await debounce.submit(1)
    await debounce.submit(2)
    await received.release()
    await debounce.wait()
    let afterDebounce = await received.values
    XCTAssertEqual(afterDebounce, [2])
    let throttle = U.Throttle<Int>(limit: .seconds(1)) { await received.append($0) }
    let now = ContinuousClock.now
    await throttle.submit(3, at: now)
    await throttle.submit(4, at: now.advanced(by: .milliseconds(999)))
    await throttle.submit(5, at: now.advanced(by: .seconds(1)))
    let afterThrottle = await received.values
    XCTAssertEqual(afterThrottle, [2, 3, 5])
  }
  @MainActor func testWebVtt() async throws {
    let file =
      "\u{FEFF}WEBVTT\r\n\r\nNOTE skip\r\n00:00.000 --> 00:01.000\r\n\r\n00:02.000 --> 00:04.000\r\nOverlap\r\n\r\nid\r\n00:01.000 --> 00:03.000 align:start\r\nOne\r\nTwo\r\n\r\n00:01.000 --> 00:01.500\r\nShort\r\n\r\n01:00:00.001 --> 01:00:01.000\r\nLater"
    let url = try XCTUnwrap(URL(string: "https://site.example/track.vtt"))
    let cues = try await U.loadWebVtt(url) { requested in
      XCTAssertEqual(requested, url)
      return (Data(file.utf8), 200)
    }
    XCTAssertEqual(cues.map(\.start), [1, 1, 2, 3600.001])
    XCTAssertEqual(U.activeWebVttText(cues, time: 1), "One\nTwo\nShort")
    XCTAssertEqual(U.activeWebVttText(cues, time: 2), "One\nTwo\nOverlap")
    XCTAssertEqual(U.activeWebVttText(cues, time: 3), "Overlap")
    XCTAssertEqual(U.activeWebVttText(cues, time: 4), "")
    XCTAssertTrue(
      U.parseWebVtt("WEBVTT\n\n00:60.000 --> 01:02.000\nbad\n\n00:05.000 --> 00:03.000\nbad")
        .isEmpty)
    XCTAssertTrue(U.parseWebVtt("NOTWEBVTT\n\n00:00.000 --> 00:01.000\nbad").isEmpty)
    do {
      _ = try await U.loadWebVtt(url) { _ in (Data(), 404) }
      XCTFail("Expected status error")
    } catch { XCTAssertEqual(error as? U.CaptionFailure, .status(404)) }
  }
}
