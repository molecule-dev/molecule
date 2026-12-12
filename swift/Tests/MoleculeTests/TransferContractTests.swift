import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(SwiftUI)
  import SwiftUI
#endif

private actor TransferLog {
  var requests: [URLRequest] = []
  var keepalive: [Bool] = []
  var responses: [HTTPResult]
  init(_ responses: [HTTPResult]) { self.responses = responses }
  func send(
    _ request: URLRequest, _ held: Bool, _ progress: @escaping NativeAxiosTransport.Progress
  ) throws -> HTTPResult {
    requests.append(request)
    keepalive.append(held)
    guard !responses.isEmpty else { throw URLError(.notConnectedToInternet) }
    if let bytes = request.httpBody?.count { progress(Int64(bytes), Int64(bytes)) }
    return responses.removeFirst()
  }
}
private struct DelayedTransfer: FileUploadTransport {
  func send(_ request: URLRequest, progress: @escaping NativeAxiosTransport.Progress) async throws
    -> HTTPResult
  {
    try await Task.sleep(for: .seconds(5))
    return .init(status: 200, data: Data())
  }
}
final class TransferContractTests: XCTestCase {
  @MainActor func testHTTPAxiosTransport() async throws {
    let url = try XCTUnwrap(URL(string: "https://transfer.example/api"))
    let data = Data(#"{"number":7}"#.utf8)
    let log = TransferLog([
      .init(status: 200, data: Data()), .init(status: 200, data: data),
      .init(status: 200, data: data),
      .init(status: 401, data: data, headers: ["Set-Cookie": "session=; Max-Age=0"]),
    ])
    let transport = try NativeAxiosTransport(
      baseURL: url, retry: .disabled,
      driver: {
        request, held, progress in try await log.send(request, held, progress)
      })
    let gate = AxiosAuthGate()
    let release = AsyncStream<Void>.makeStream()
    let client = transport.client
    await gate.install(on: client) { bootstrap in
      _ = try await bootstrap(.init(.get, "/restore"))
      for await _ in release.stream { break }
      await client.setAuthToken("restored")
    }
    async let first = client.get("/first")
    async let second = client.get("/second")
    let until = ContinuousClock.now.advanced(by: .seconds(1))
    while await gate.held < 2 && ContinuousClock.now < until { await Task.yield() }
    let count = await gate.held
    release.continuation.finish()
    XCTAssertEqual(count, 2)
    let result = try await [first, second]
    XCTAssertEqual(try result[0].payload(as: .json), .json(.object(["number": .integer(7)])))
    XCTAssertEqual(try result[1].payload(as: .text), .text(String(decoding: data, as: UTF8.self)))
    XCTAssertEqual(try result[0].payload(as: .bytes), .bytes(data))
    XCTAssertFalse(result[0].statusText.isEmpty)
    let blob = AxiosHTTPClient.Response(
      200, headers: ["Content-Type": "image/png"], data: Data([255]))
    XCTAssertEqual(try blob.payload(as: .blob), .blob(Data([255]), mimeType: "image/png"))
    XCTAssertThrowsError(try blob.payload(as: .json))
    var write = URLRequest(url: url.appendingPathComponent("account"))
    write.httpMethod = "PATCH"
    write.httpBody = Data([1, 2, 3])
    let progress = AsyncStream<[Int64]>.makeStream()
    let failure = try await transport.send(write) { progress.continuation.yield([$0, $1]) }
    progress.continuation.finish()
    var observed: [[Int64]] = []
    for await value in progress.stream { observed.append(value) }
    XCTAssertEqual(observed, [[3, 3]])
    XCTAssertEqual(failure.status, 401)
    XCTAssertEqual(failure.header("set-cookie"), "session=; Max-Age=0")
    XCTAssertEqual(failure.data, data)
    let calls = await log.requests
    let budgets = await log.keepalive
    XCTAssertEqual(calls.count, 4)
    XCTAssertEqual(calls.first?.url?.path, "/api/restore")
    XCTAssertNil(calls.first?.value(forHTTPHeaderField: "Authorization"))
    XCTAssertTrue(
      calls.dropFirst().allSatisfy {
        $0.value(forHTTPHeaderField: "Authorization") == "Bearer restored"
          && !$0.httpShouldHandleCookies
      })
    XCTAssertEqual(budgets, [false, false, false, true])
    do {
      _ = try await transport.send(write)
      XCTFail("Expected network error")
    } catch let error as URLError { XCTAssertEqual(error.code, .notConnectedToInternet) }
    let reports = AsyncStream<AxiosAuthGate.Diagnostic>.makeStream()
    let fallback = AxiosAuthGate(timeout: .milliseconds(5)) { reports.continuation.yield($0) }
    await fallback.setRestore { try await Task.sleep(for: .seconds(5)) }
    try await fallback.wait(.init(.get, "/private?query=hidden#discard"))
    try await fallback.wait(.init(.get, "/second"))
    await fallback.setRestore(nil)
    let rejected = AxiosAuthGate { reports.continuation.yield($0) }
    await rejected.setRestore { throw URLError(.cannotConnectToHost) }
    try await rejected.wait(.init(.get, "/third"))
    reports.continuation.finish()
    var diagnostics: [AxiosAuthGate.Diagnostic] = []
    for await event in reports.stream { diagnostics.append(event) }
    XCTAssertEqual(diagnostics, [.stalled(count: 1, requests: ["GET /private"]), .rejected])
  }
  @MainActor func testFileUploadSession() async throws {
    let url = try XCTUnwrap(URL(string: "https://transfer.example/upload"))
    let registry = BondRegistry()
    let provider = FilePondProvider(transport: DelayedTransfer())
    await registry.bond(MediaBonds.upload, name: "test", provider)
    let destination = UploadDestination(url: url)
    var options = FileUploadOptions(
      destination: destination,
      policy: .init(size: 1...3, maximumFiles: 2, mimeTypes: ["text/*"], extensions: [".TXT"]),
      maxConcurrent: 1)
    var errors: [[String]] = []
    var removed: [UploadFile] = []
    var settled = 0
    options.validate = { file in file.name == "skip.txt" ? "reserved" : nil }
    options.event = { event in
      switch event {
      case .rejected(_, let reasons): errors.append(reasons)
      case .removed(let file): removed.append(file)
      case .settled: settled += 1
      default: break
      }
    }
    let session = try await UploadSession.bonded(options, in: registry, name: "test")
    let local = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data([42]).write(to: local)
    defer { try? FileManager.default.removeItem(at: local) }
    let one = try XCTUnwrap(
      session.addAssets([.init(local, name: "one.txt", mimeType: "text/plain")]).first)
    let selected = SelectedFile(name: "two.TXT", type: "text/plain", data: Data([8]))
    let accepted = session.addFiles([
      .init(name: "bad.png", type: "image/png", data: Data()),
      .init(name: "skip.txt", type: "text/plain", data: Data([1])), selected, selected,
    ])
    let two = try XCTUnwrap(accepted.first)
    XCTAssertEqual(accepted.count, 1)
    XCTAssertEqual(errors.map(\.count), [3, 1, 1])
    XCTAssertEqual(errors[1], ["reserved"])
    XCTAssertNotEqual(one.filePondID, two.filePondID)
    XCTAssertTrue(one.filePondID.hasPrefix("fp-"))
    let bytes = try await one.source.data()
    XCTAssertEqual(bytes, Data([42]))
    XCTAssertFalse(session.isUploading)
    session.upload()
    XCTAssertTrue(session.isUploading)
    XCTAssertEqual(session.file(two.filePondID)?.status, .idle)
    session.cancelUpload(one.filePondID)
    XCTAssertEqual(session.file(one.filePondID)?.status, .cancelled)
    XCTAssertEqual(session.file(two.filePondID)?.status, .preparing)
    session.removeFile(two.filePondID)
    XCTAssertEqual(removed.first?.status, .cancelled)
    XCTAssertNil(session.file(two.filePondID))
    session.retryAll()
    XCTAssertEqual(session.files.first?.status, .idle)
    session.upload()
    session.cancelAll()
    XCTAssertEqual(settled, 1)
    XCTAssertEqual(session.files.first?.status, .cancelled)
    XCTAssertFalse(session.isUploading)
    session.clearFiles()
    XCTAssertEqual(session.totalProgress, 0)
    session.destroy()
    XCTAssertTrue(session.addFiles([selected]).isEmpty)
    XCTAssertTrue(session.instance.destroyed)
  }
  @MainActor func testFileUploadFilePondProvider() async throws {
    let url = try XCTUnwrap(URL(string: "https://transfer.example/files?scope=a"))
    let origin = try XCTUnwrap(URL(string: "https://transfer.example"))
    let log = TransferLog([
      .init(status: 413, data: Data()), .init(status: 201, data: Data(#""stored""#.utf8)),
      .init(status: 200, data: Data("plain".utf8)),
      .init(status: 200, data: Data(#"{"id":"asset"}"#.utf8)),
    ])
    let transport = try NativeAxiosTransport(
      baseURL: origin, retry: .disabled,
      driver: {
        request, held, progress in try await log.send(request, held, progress)
      })
    var destination = UploadDestination(url: url)
    destination.method = .put
    destination.headers = ["X-Batch": "7"]
    destination.fieldName = "asset"
    destination.fields = ["folder": "photos"]
    let selected = SelectedFile(name: "record.bin", type: "", data: Data([255, 0, 9]))
    var options = FileUploadOptions(destination: destination, multiple: false, autoUpload: true)
    var events: [String] = []
    options.event = { event in
      switch event {
      case .error: events.append("error")
      case .complete: events.append("complete")
      case .settled: events.append("settled")
      case .progress(let file): events.append("progress-\(file.progress)")
      default: break
      }
    }
    let provider = FilePondProvider(transport: transport)
    let session = UploadSession(options, provider: provider)
    let accepted = session.addFiles([selected, selected])
    XCTAssertEqual(accepted.count, 1)
    let id = try XCTUnwrap(accepted.first?.filePondID)
    await session.waitForUploads()
    XCTAssertEqual(session.file(id)?.status, .error)
    XCTAssertEqual(session.file(id)?.error, FilePondFailure.status(413).localizedDescription)
    session.retry(id)
    XCTAssertNil(session.file(id)?.error)
    await session.waitForUploads()
    XCTAssertEqual(session.totalProgress, 100)
    XCTAssertEqual(session.file(id)?.status, .complete)
    XCTAssertEqual(session.file(id)?.result, "stored")
    XCTAssertEqual(
      events.filter { !$0.hasPrefix("progress") }, ["error", "settled", "complete", "settled"])
    XCTAssertTrue(events.contains("progress-100"))
    let requests = await log.requests
    XCTAssertEqual(requests.count, 2)
    let request = try XCTUnwrap(requests.last)
    XCTAssertEqual(request.url, url)
    XCTAssertEqual(request.httpMethod, "PUT")
    XCTAssertEqual(request.value(forHTTPHeaderField: "X-Batch"), "7")
    XCTAssertTrue(
      request.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("multipart/form-data; boundary=")
        == true)
    let body = try XCTUnwrap(request.httpBody)
    XCTAssertNotNil(body.range(of: Data("name=\"folder\"\r\n\r\nphotos".utf8)))
    XCTAssertNotNil(
      body.range(
        of: Data(
          "name=\"asset\"; filename=\"record.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            .utf8) + Data([255, 0, 9])))
    session.clearFiles()
    session.addFiles([selected])
    await session.waitForUploads()
    XCTAssertEqual(session.files.first?.result, "plain")
    let custom = FilePondProvider(transport: transport) { value in
      guard case .object(let fields) = value, case .string(let result) = fields["id"] else {
        throw FilePondFailure.invalidResponse
      }
      return result
    }.createUploader(options)
    custom.addFiles([selected])
    await custom.waitForUploads()
    XCTAssertEqual(custom.files.first?.result, "asset")
    custom.addFiles([selected])
    await custom.waitForUploads()
    XCTAssertEqual(custom.files.last?.error, FilePondFailure.network.localizedDescription)
    let timed = FilePondProvider(timeout: 5, transport: DelayedTransfer()).createUploader(options)
    timed.addFiles([selected])
    await timed.waitForUploads()
    XCTAssertEqual(timed.files.first?.error, FilePondFailure.timeout.localizedDescription)
    XCTAssertFalse(timed.isUploading)
    #if canImport(SwiftUI)
      _ = MoleculeUploadSession(session).body
    #endif
  }
}
