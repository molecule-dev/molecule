import Foundation
import MoleculeCore
import XCTest

private func expectDatabaseError(
  _ code: LocalDBError.Code, file: StaticString = #filePath, line: UInt = #line,
  _ action: () async throws -> Void
) async {
  do {
    try await action()
    XCTFail("Expected \(code)", file: file, line: line)
  } catch {
    XCTAssertEqual(
      (error as? LocalDBError)?.code, code, String(describing: error), file: file, line: line)
  }
}

final class LocalDatabaseTests: XCTestCase {
  func testLocalDatabase() async throws {
    let registry = BondRegistry()
    await expectDatabaseError(.unavailable) {
      _ = try await LocalDatabaseBond.getProvider(registry)
    }
    let provider = try SQLiteDatabaseProvider(directory: nil)
    await registry.bond(LocalDatabaseBond.key, provider)
    let selected = try await LocalDatabaseBond.getProvider(registry)
    let first = LocalDBMigration(
      version: 1, name: "messages",
      statements: [
        "CREATE TABLE messages(id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
        "INSERT INTO messages(body) VALUES ('hello')",
      ])
    let second = LocalDBMigration(
      version: 2, name: "star",
      statements: ["ALTER TABLE messages ADD COLUMN star INTEGER NOT NULL DEFAULT 0"])
    XCTAssertThrowsError(try LocalDBMigration.ordered([first, first]))
    XCTAssertThrowsError(
      try LocalDBMigration.ordered([.init(version: 0, name: "bad", statements: [])]))
    let bad = LocalDBMigration(
      version: 3, name: "broken",
      statements: ["CREATE TABLE leaked(id INTEGER)", "INSERT INTO bad VALUES(1)"])
    await expectDatabaseError(.sql) {
      _ = try await selected.open(name: "A", migrations: [second, bad, first])
    }
    let db = try await selected.open(name: "A", migrations: [second, first])
    let info = try await db.info()
    XCTAssertEqual(info.backend, .memory)
    XCTAssertFalse(info.persistent)
    XCTAssertEqual(info.schemaVersion, 2)
    XCTAssertEqual(info.attempts.map(\.ok), [true])
    let tables = try await db.query("SELECT name FROM sqlite_master WHERE type='table'")
    XCTAssertEqual(tables, [["name": .text("messages")]])
    await expectDatabaseError(.schemaTooNew) {
      _ = try await selected.open(name: "A", migrations: [first])
    }
    enum Cancel: Error { case stop }
    do {
      try await db.transaction { tx in
        try await tx.exec("UPDATE messages SET star=1")
        throw Cancel.stop
      }
      XCTFail("Transaction swallowed error")
    } catch Cancel.stop {}
    let afterRollback = try await db.query("SELECT body,star FROM messages")
    XCTAssertEqual(afterRollback, [["body": .text("hello"), "star": .integer(0)]])
    let stale = try await db.transaction { tx in
      try await tx.exec("UPDATE messages SET star=2")
      await expectDatabaseError(.invalid) { _ = try await db.query("SELECT 1") }
      await expectDatabaseError(.sql) { try await tx.exec("COMMIT") }
      return tx
    }
    await expectDatabaseError(.closed) { _ = try await stale.query("SELECT 1") }
    await db.close()
    await expectDatabaseError(.closed) { _ = try await db.info() }
    let reopened = try await selected.open(name: "A")
    let rows = try await reopened.query("SELECT star FROM messages")
    XCTAssertEqual(rows, [["star": .integer(2)]])
    try await selected.destroy(name: "A")
    await expectDatabaseError(.closed) { _ = try await reopened.query("SELECT 1") }
    let quota = LocalDBError(sqliteCode: 269, message: "full")
    XCTAssertEqual(quota.code, .quotaExceeded)
    XCTAssertEqual(
      try JSONDecoder().decode(LocalDBError.self, from: JSONEncoder().encode(quota)), quota)
  }

  func testSQLiteDatabaseProvider() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    XCTAssertThrowsError(try SQLiteDatabaseProvider(directory: root, namespace: "../bad"))
    XCTAssertThrowsError(try SQLiteDatabaseProvider.storageKey(""))
    XCTAssertThrowsError(try SQLiteDatabaseProvider.storageKey(String(repeating: "ç", count: 51)))
    XCTAssertEqual(try SQLiteDatabaseProvider.storageKey("account-1"), "account-1")
    XCTAssertEqual(try SQLiteDatabaseProvider.storageKey("A"), "x-41")
    XCTAssertNotEqual(
      try SQLiteDatabaseProvider.storageKey("A"), try SQLiteDatabaseProvider.storageKey("x-41"))
    let provider = try SQLiteDatabaseProvider(directory: root, namespace: " example ")
    let probe = try await provider.probe()
    XCTAssertEqual(probe.backend, .native)
    XCTAssertTrue(probe.persistent)
    XCTAssertTrue(probe.engine.hasPrefix("SQLite "))
    XCTAssertTrue(probe.fts5)
    let files = try FileManager.default.contentsOfDirectory(
      atPath: root.appendingPathComponent("example").path)
    XCTAssertEqual(files, [])
    let db = try await provider.open(name: "A")
    try await db.exec(
      "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT UNIQUE, bytes BLOB); CREATE VIRTUAL TABLE search USING fts5(body)"
    )
    let inserted = try await db.exec(
      "INSERT INTO items(name,bytes) VALUES(:name,$bytes)",
      .named([":name": .text("a\0b"), "$bytes": .blob(Data([0, 255, 42]))]))
    XCTAssertEqual(inserted, .init(changes: 1, lastInsertRowID: 1))
    let batch = try await db.execMany(
      "INSERT INTO items(name,bytes) VALUES(?,?)",
      [[.text("x"), .blob(Data())], [.text("y"), .null]])
    XCTAssertEqual(batch, .init(changes: 2, lastInsertRowID: 3))
    await expectDatabaseError(.sql) {
      try await db.execMany(
        "INSERT INTO items(name) VALUES(?)", [[.text("unexpected")], [.text("x")]])
    }
    await expectDatabaseError(.invalid) {
      try await db.exec(
        "DELETE FROM items WHERE id=?; DELETE FROM items", .positional([.integer(1)]))
    }
    await expectDatabaseError(.invalid) {
      _ = try await db.query("SELECT :name", .named(["name": .null]))
    }
    await expectDatabaseError(.sql) { try await db.exec("ATTACH ':memory:' AS other") }
    try await db.exec("INSERT INTO search(body) VALUES ('Quarterly budget')")
    let found = try await db.query(
      "SELECT body, ? AS score FROM search WHERE search MATCH ?",
      .positional([.real(1.25), .text("budget")]))
    XCTAssertEqual(found, [["body": .text("Quarterly budget"), "score": .real(1.25)]])
    await db.close()
    let fresh = try SQLiteDatabaseProvider(directory: root, namespace: "example")
    let reopened = try await fresh.open(name: "A")
    let rows = try await reopened.query("SELECT name,bytes FROM items ORDER BY id")
    XCTAssertEqual(
      rows,
      [
        ["name": .text("a\0b"), "bytes": .blob(Data([0, 255, 42]))],
        ["name": .text("x"), "bytes": .blob(Data())], ["name": .text("y"), "bytes": .null],
      ])
    let other = try await fresh.open(name: "a")
    await expectDatabaseError(.sql) { _ = try await other.query("SELECT * FROM items") }
    let estimate = await fresh.estimate()
    XCTAssertGreaterThan(try XCTUnwrap(estimate.usage), 0)
    try await provider.destroy(name: "A")
    await expectDatabaseError(.closed) { _ = try await reopened.info() }
    let isolated = try await other.query("SELECT 1 AS one")
    XCTAssertEqual(isolated, [["one": .integer(1)]])
    try await other.destroy()
  }

  func testSQLiteIsolationAndLifecycle() async throws {
    let provider = try SQLiteDatabaseProvider(directory: nil)
    let first = try await provider.open(name: "shared")
    let second = try await provider.open(name: "shared")
    let third = try await provider.open(name: "shared")
    let initial = try await second.info()
    XCTAssertEqual(initial.role, .follower)
    var events = try await second.subscribe().makeAsyncIterator()
    var sibling = try await third.subscribe().makeAsyncIterator()
    try await first.exec("CREATE TABLE counter(n INTEGER);INSERT INTO counter VALUES(0)")
    try await withThrowingTaskGroup(of: Void.self) { group in
      for i in 0..<20 {
        let handle = i.isMultiple(of: 2) ? first : second
        group.addTask {
          try await handle.transaction { tx in
            let rows = try await tx.query("SELECT n FROM counter")
            guard case .integer(let value) = rows.first?["n"] else {
              throw LocalDBError(.invalid, "Missing counter")
            }
            await Task.yield()
            try await tx.exec("UPDATE counter SET n=?", .positional([.integer(value + 1)]))
          }
        }
      }
      try await group.waitForAll()
    }
    let final = try await third.query("SELECT n FROM counter")
    XCTAssertEqual(final, [["n": .integer(20)]])
    await first.close()
    let current = try await second.info()
    XCTAssertEqual(current.role, .owner)
    try await third.destroy()
    let changed = await events.next()
    let destroyed = await events.next()
    let alsoDestroyed = await sibling.next()
    XCTAssertEqual(changed, .ownerChanged(.owner))
    XCTAssertEqual(destroyed, .destroyed)
    XCTAssertEqual(alsoDestroyed, .destroyed)
    let recreated = try await provider.open(name: "shared")
    await expectDatabaseError(.closed) { try await second.destroy() }
    let tables = try await recreated.query("SELECT name FROM sqlite_master")
    XCTAssertEqual(tables, [])
    try await recreated.destroy()
  }
}
