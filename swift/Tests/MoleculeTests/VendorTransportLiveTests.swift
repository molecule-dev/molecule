#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeFeatures
  import MoleculeCore
  import XCTest
  #if canImport(FoundationNetworking)
    import FoundationNetworking
  #endif
  #if canImport(SwiftUI)
    import SwiftUI
  #endif

  /// An ephemeral origin for every test. No vendor library, credentials, DNS
  /// lookup or external service is involved. Node parses the actual HTTP bodies.
  private final class VendorOrigin: Sendable {
    let base, secure: URL
    let process: Process
    private let input: Pipe
    private let client: AxiosHTTPClient
    init() throws {
      let process = Process()
      let input = Pipe()
      let output = Pipe()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
      process.arguments = ["node", "-e", Self.script]
      process.standardInput = input
      process.standardOutput = output
      try process.run()
      let line = String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard let port = UInt16(line), port > 0, let base = URL(string: "http://127.0.0.1:\(port)"),
        let secure = URL(string: "https://127.0.0.1:\(port)")
      else {
        if process.isRunning { process.terminate() }
        process.waitUntilExit()
        if process.terminationStatus == 127 {
          throw XCTSkip("Node is required for loopback HTTP contract tests")
        }
        throw URLError(.cannotConnectToHost)
      }
      self.base = base
      self.secure = secure
      self.input = input
      self.process = process
      client = try AxiosHTTPClient(baseURL: base, timeout: 5, retry: .disabled)
    }
    func stop() {
      try? input.fileHandleForWriting.close()
      process.waitUntilExit()
    }
    var transport: AnalyticsIngestion.Transport {
      { [client, secure] request, keepalive in
        // Production ingestion requires HTTPS. Forward only this fixture's exact
        // loopback authority and port to its local HTTP listener.
        guard let url = request.url, url.scheme == "https", url.host == "127.0.0.1",
          url.port == secure.port,
          request.httpMethod == "POST",
          let parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { throw URLError(.badURL) }
        let path = parts.percentEncodedPath + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
        return try await client.request(
          .init(
            .post, path, headers: request.allHTTPHeaderFields ?? [:], body: request.httpBody,
            keepalive: keepalive))
      }
    }
    struct Entry: Decodable {
      let path, method: String
      let query, headers: [String: String]
      let body: SocketValue?
      var fields: [String: SocketValue] {
        switch body {
        case .object(let fields): return fields
        case .array(let array):
          if case .object(let fields) = array.first { return fields }
          return [:]
        default: return [:]
        }
      }
      var properties: [String: SocketValue] {
        if case .object(let fields) = fields["properties"] { return fields }
        return [:]
      }
    }
    func entries() async throws -> [Entry] { try await client.get("/entries").decode([Entry].self) }
    private static let script = #"""
      const {createServer}=require('node:http'), {gunzipSync}=require('node:zlib');
      const entries=[];
      const server=createServer(async (req,res)=>{
        const url=new URL(req.url,'http://127.0.0.1'), path=url.pathname;
        const send=(status,value,headers={})=>{
          res.writeHead(status,{'Content-Type':'application/json',...headers});
          res.end(value===undefined?undefined:JSON.stringify(value))
        };
        if(path==='/entries')return send(200,entries);
        try{
          const chunks=[];
          for await(const part of req)chunks.push(part);
          const data=Buffer.concat(chunks),headers=req.headers,query=Object.fromEntries(url.searchParams);
          let body=null;
          if(headers['content-type']?.startsWith('multipart/form-data;')){
            const fields=await new Response(data,{headers:{'Content-Type':headers['content-type']}}).formData();
            const asset=fields.get('asset');
            body={name:asset.name,type:asset.type,folder:fields.get('folder'),bytes:Buffer.from(await asset.arrayBuffer()).toString('base64')};
          }else if(data.length){
            body=JSON.parse((query.format==='gzip'?gunzipSync(data):data).toString('utf8'));
          }
          entries.push({method:req.method,path,headers,query,body});
          const attempts=entries.filter(item=>item.path===path).length;
          if(path==='/api/retry'&&attempts===1)return send(429,{}, {'Retry-After':'0'});
          if(path==='/api/auth')return send(401,{code:'private',errorKey:'expired'});
          if(path==='/api/noContent')return send(204);
          if(path==='/api/issue')return send(200,{}, {'Set-Cookie':'fixture=ok; Path=/api; HttpOnly'});
          if(path==='/api/echo'||path==='/api/retry')return send(200,{method:req.method,body,cookie:headers.cookie??null},{'X-Contract':'checked'});
          if(path==='/upload'&&attempts===1)return send(413,{});
          if(path==='/upload')return send(201,{id:'confirmed'});
          if(path==='/slow'){const timer=setTimeout(()=>send(200,{}),10000);res.on('close',()=>clearTimeout(timer));return}
          if(path==='/track'&&attempts===1)return send(200,0);
          if(path==='/capture/'&&attempts===1)return send(429,{});
          if(['/track','/engage','/groups','/capture/','/record'].includes(path))return send(200,1);
          send(404,{});
        }catch{send(400,{error:'invalid body'})}
      });
      server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
      process.stdin.resume();
      process.stdin.once('end',()=>{server.close();server.closeAllConnections()});
      setTimeout(()=>process.exit(1),45000).unref();
      """#
  }

  final class VendorTransportLiveTests: XCTestCase {
    @MainActor func testMixpanelLive() async throws {
      let origin = try VendorOrigin()
      defer { origin.stop() }
      let marker = UUID().uuidString
      let project = UUID().uuidString
      let provider = try MixpanelReplay(
        token: project, host: origin.secure, flushAt: 20,
        hooks: [
          { event in
            guard event.name != "filtered" else { return nil }
            var event = event
            event.properties["fromHook"] = .string("/settings?code=" + marker)
            return event
          }
        ], transport: origin.transport)
      let id = UUID()
      let page = "/home?token=" + marker
      let events: [SocketValue] = [.object(["href": .string(page), "safe": .string("fixture")])]
      let denied = try await provider.sendReplay(
        events: events, replayID: id, sequence: 0, distinctID: "user")
      XCTAssertFalse(denied)
      await provider.consent(true)
      await provider.identify("user", email: "name@example.invalid", name: "Test")
      await provider.group("group", traits: ["team": .string("North")])
      await provider.page(name: "Home", url: page, path: "/home")
      await provider.track("filtered")
      await provider.flush()
      let failed = await provider.pipeline.failed
      XCTAssertTrue(failed)
      await provider.flush()
      let pending = await provider.pipeline.queued
      XCTAssertEqual(pending, 0)
      try await provider.sendReplay(
        events: events, replayID: id, sequence: 0, distinctID: "user",
        metadata: ["current_url": page, "secret": marker], encoding: .json)
      try await provider.sendReplay(
        events: events + [.object(["block": .string(String(repeating: "z", count: 66000))])],
        replayID: id, sequence: 1, distinctID: "user", metadata: ["current_url": page])
      let calls = try await origin.entries()
      XCTAssertEqual(
        calls.map(\.path),
        ["/track", "/track", "/engage", "/engage", "/groups", "/track", "/record", "/record"])
      guard calls.count == 8 else { return }
      XCTAssertEqual(calls[0].body, calls[1].body)
      XCTAssertEqual(calls[0].properties["token"], .string(project))
      XCTAssertEqual(calls[2].fields["$distinct_id"], .string("user"))
      XCTAssertEqual(calls[4].fields["$group_id"], .string("group"))
      XCTAssertEqual(calls[5].fields["event"], .string("Page View"))
      XCTAssertEqual(calls[5].properties["company"], .array([.string("group")]))
      XCTAssertEqual(calls[5].properties["fromHook"], .string("/settings?code=[REDACTED]"))
      XCTAssertEqual(calls[5].properties["page_url"], .string("/home?token=[REDACTED]"))
      XCTAssertEqual(calls.suffix(2).map { $0.query["format"] }, ["json", "gzip"])
      for entry in calls.suffix(2) {
        XCTAssertEqual(
          entry.headers["authorization"],
          "Basic " + Data((project + ":").utf8).base64EncodedString())
        XCTAssertEqual(entry.query["replay_id"], id.uuidString.lowercased())
        XCTAssertEqual(entry.query["current_url"], "/home?token=[REDACTED]")
        XCTAssertNil(entry.query["secret"])
        XCTAssertEqual(entry.fields["href"], .string("/home?token=[REDACTED]"))
        XCTAssertEqual(entry.fields["safe"], .string("fixture"))
      }
      XCTAssertFalse(String(describing: calls).contains(marker))
    }

    @MainActor func testPostHogLive() async throws {
      let origin = try VendorOrigin()
      defer { origin.stop() }
      let marker = UUID().uuidString
      let project = UUID().uuidString
      let observed = AsyncStream<AnalyticsIngestion.Event>.makeStream()
      let source = try PostHogAnalytics(
        apiKey: project, host: origin.secure,
        hooks: [
          { event in
            var event = event
            event.properties["url"] = .string("/from-hook?signature=" + marker)
            return event
          }
        ], observer: { observed.continuation.yield($0) }, transport: origin.transport)
      await source.consent(true)
      let disabled = PostHogAutocapture(source)
      await disabled.interaction(.click, on: .button, id: "not-selected")
      let provider = PostHogAutocapture(source, autocapture: true)
      await provider.identify("user", email: nil, name: "Name")
      let failed = await provider.pipeline.failed
      XCTAssertTrue(failed)
      await provider.flush()
      await provider.group("co", traits: ["tier": .string("A")])
      await provider.interaction(.click, on: .button, id: "unsafe?code=" + marker)
      await provider.interaction(
        .click, on: .button, id: "save", screen: "Settings",
        timestamp: Date(timeIntervalSince1970: 1.5))
      await provider.page(name: "Settings", url: "/settings?code=" + marker, path: "/settings")
      await provider.reset()
      await provider.track("anonymous")
      await provider.consent(false)
      await provider.interaction(.click, on: .button, id: "revoked")
      observed.continuation.finish()
      var names = [String]()
      for await event in observed.stream {
        names.append(event.name)
        XCTAssertEqual(event.properties["url"], .string("/from-hook?signature=[REDACTED]"))
        XCTAssertFalse(String(describing: event).contains(marker))
        XCTAssertFalse(String(describing: event).contains(project))
      }
      XCTAssertEqual(
        names, ["$identify", "$groupidentify", "$autocapture", "$pageview", "anonymous"])
      let calls = try await origin.entries()
      XCTAssertEqual(calls.count, 6)
      guard calls.count == 6 else { return }
      XCTAssertTrue(
        calls.allSatisfy { $0.path == "/capture/" && $0.fields["api_key"] == .string(project) })
      XCTAssertEqual(calls[0].body, calls[1].body)
      XCTAssertEqual(calls[2].properties["$group_key"], .string("co"))
      XCTAssertEqual(calls[3].fields["event"], .string("$autocapture"))
      XCTAssertEqual(calls[3].fields["timestamp"], .string("1970-01-01T00:00:01.500Z"))
      XCTAssertEqual(
        calls[3].properties["$elements"],
        .array([.object(["tag_name": .string("button"), "attr__id": .string("save")])]))
      XCTAssertEqual(calls[4].properties["$current_url"], .string("/settings?code=[REDACTED]"))
      XCTAssertNotEqual(calls[5].fields["distinct_id"], .string("user"))
      XCTAssertNil(calls[5].properties["$groups"])
      XCTAssertFalse(String(describing: calls).contains(marker))
      #if canImport(SwiftUI)
        _ = EmptyView().postHogTap(provider, id: "button")
      #endif
    }
    @MainActor func testAxiosLive() async throws {
      let origin = try VendorOrigin()
      defer { origin.stop() }
      let wire = try NativeAxiosTransport(
        baseURL: origin.base.appendingPathComponent("api"), headers: ["X-Default": "first"],
        retry: .init(maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, statuses: [429]))
      let client = wire.client
      let identity = UUID().uuidString
      await client.setAuthToken(identity)
      let hook = await client.onRequest { input in
        var output = input
        output.headers["X-Modified"] = "before"
        return output
      }
      let request = AxiosHTTPClient.Request(
        .post, "/api/retry?keep=yes", headers: ["Idempotency-Key": UUID().uuidString],
        params: [.init(name: "tag", value: "A+B test")])
      let result = try await client.sendJSON(["title": "Résumé"], config: request)
      XCTAssertEqual(result.status, 200)
      XCTAssertEqual(result.config.url, request.url)
      XCTAssertNil(result.config.headers["authorization"])
      XCTAssertEqual(result.response.header("x-contract"), "checked")
      XCTAssertEqual(
        result.payload,
        .json(
          .object([
            "method": .string("POST"), "body": .object(["title": .string("Résumé")]),
            "cookie": .null,
          ])))
      await client.remove(hook)
      await client.setDefaultHeader("x-default", "second")
      await client.setAuthToken(nil)
      _ = try await client.request(.init(.get, "issue", withCredentials: true))
      let cookie = try await client.exchange(
        .init(.get, "/api/echo", withCredentials: true), as: .json)
      XCTAssertEqual(
        cookie.payload,
        .json(.object(["method": .string("GET"), "body": .null, "cookie": .string("fixture=ok")])))
      let isolated = try await client.exchange(
        .init(.get, "echo", withCredentials: false), as: .json)
      XCTAssertEqual(
        isolated.payload,
        .json(.object(["method": .string("GET"), "body": .null, "cookie": .null])))
      let empty = try await client.exchange(.init(.delete, "noContent"), as: .json)
      XCTAssertEqual(empty.status, 204)
      XCTAssertEqual(empty.payload, .json(.null))
      let events = AsyncStream<AxiosHTTPClient.AuthEvent>.makeStream()
      await client.onAuthError { events.continuation.yield($0) }
      let marker = UUID().uuidString
      do {
        _ = try await client.request(.init(.get, "auth?token=" + marker, withCredentials: true))
        XCTFail("401 returned success")
      } catch let failure as AxiosHTTPClient.Failure {
        XCTAssertEqual(failure.status, 401)
        XCTAssertEqual(
          failure.body, .object(["code": .string("[REDACTED]"), "errorKey": .string("expired")]))
      }
      events.continuation.finish()
      var reported = [AxiosHTTPClient.AuthEvent]()
      for await event in events.stream { reported.append(event) }
      XCTAssertEqual(reported.count, 1)
      XCTAssertEqual(reported.first?.url, "auth?token=[REDACTED]")
      XCTAssertEqual(reported.first?.sentCredentials, true)
      let requests = try await origin.entries()
      XCTAssertEqual(
        requests.map(\.path),
        [
          "/api/retry", "/api/retry", "/api/issue", "/api/echo", "/api/echo", "/api/noContent",
          "/api/auth",
        ])
      for entry in requests.prefix(2) {
        XCTAssertEqual(entry.headers["authorization"], "Bearer " + identity)
        XCTAssertEqual(entry.headers["x-modified"], "before")
        XCTAssertEqual(entry.query, ["keep": "yes", "tag": "A+B test"])
        XCTAssertEqual(entry.headers["idempotency-key"], request.headers["Idempotency-Key"])
        XCTAssertEqual(entry.headers["content-type"], "application/json")
      }
      for entry in requests.dropFirst(2) {
        XCTAssertNil(entry.headers["x-modified"])
        XCTAssertNil(entry.headers["authorization"])
        XCTAssertEqual(entry.headers["x-default"], "second")
      }
      let held = await client.keepaliveBytes
      XCTAssertEqual(held, 0)
    }

    @MainActor func testFilePondLive() async throws {
      let origin = try VendorOrigin()
      defer { origin.stop() }
      let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
        UUID().uuidString, isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: directory) }
      let file = directory.appendingPathComponent("asset.txt")
      let contents = Data("one\ntwo\nrésumé\n".utf8)
      try contents.write(to: file)
      var destination = UploadDestination(url: origin.base.appendingPathComponent("upload"))
      destination.method = .put
      destination.fieldName = "asset"
      destination.headers = ["X-Folder": "docs"]
      destination.fields = ["folder": "notes"]
      var options = FileUploadOptions(
        destination: destination, policy: .init(mimeTypes: ["text/*"], extensions: [".txt"]),
        multiple: false, autoUpload: true)
      var events = [String]()
      options.event = { event in
        switch event {
        case .added: events.append("added")
        case .progress(let file): events.append("progress-\(file.progress)")
        case .error: events.append("error")
        case .complete: events.append("complete")
        case .settled: events.append("settled")
        default: break
        }
      }
      let provider = FilePondProvider { value in
        guard case .object(let fields) = value, case .string(let id) = fields["id"] else {
          throw FilePondFailure.invalidResponse
        }
        return id
      }
      let session = UploadSession(options, provider: provider)
      XCTAssertThrowsError(try session.addLocalFiles([origin.base]))
      let added = try session.addLocalFiles([file, file])
      XCTAssertEqual(added.count, 1)
      let entry = try XCTUnwrap(added.first)
      await session.waitForUploads()
      XCTAssertEqual(
        session.file(entry.filePondID)?.error, FilePondFailure.status(413).localizedDescription)
      session.retry(entry.filePondID)
      await session.waitForUploads()
      XCTAssertEqual(session.file(entry.filePondID)?.result, "confirmed")
      XCTAssertEqual(session.totalProgress, 100)
      XCTAssertEqual(
        events.filter { !$0.hasPrefix("progress") },
        ["added", "error", "settled", "complete", "settled"])
      XCTAssertTrue(events.contains("progress-100"))
      let requests = try await origin.entries()
      XCTAssertEqual(requests.count, 2)
      for request in requests {
        XCTAssertEqual(request.method, "PUT")
        XCTAssertEqual(request.headers["x-folder"], "docs")
        XCTAssertEqual(
          request.fields,
          [
            "name": .string("asset.txt"), "type": .string("text/plain"),
            "bytes": .string(contents.base64EncodedString()), "folder": .string("notes"),
          ])
      }
      var slow = UploadDestination(url: origin.base.appendingPathComponent("slow"))
      slow.fieldName = "asset"
      let settings = FileUploadOptions(destination: slow)
      let timed = try await FilePondProvider(timeout: 200).upload([entry.source], options: settings)
      XCTAssertEqual(timed.first?.error, FilePondFailure.timeout.localizedDescription)
      let upload = Task { try await provider.upload([entry.source], options: settings) }
      let deadline = ContinuousClock.now.advanced(by: .seconds(4))
      while try await origin.entries().filter({ $0.path == "/slow" }).count < 2
        && ContinuousClock.now < deadline
      {
        try await Task.sleep(for: .milliseconds(20))
      }
      upload.cancel()
      do {
        _ = try await upload.value
        XCTFail("Cancelled batch returned success")
      } catch is CancellationError {}
      let slowCalls = try await origin.entries().filter { $0.path == "/slow" }
      XCTAssertEqual(slowCalls.count, 2)
      session.destroy()
    }
  }
#endif
