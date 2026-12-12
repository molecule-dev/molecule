import CSQLite
import Foundation

public enum SQLValue: Sendable, Equatable {
  case null
  case integer(Int64)
  case real(Double)
  case text(String)
  case blob(Data)
}
public enum SQLParams: Sendable {
  case positional([SQLValue])
  case named([String: SQLValue])
}
public typealias SQLRow = [String: SQLValue]

public struct SQLRunResult: Sendable, Equatable {
  public let changes: Int
  public let lastInsertRowID: Int64
  public init(changes: Int, lastInsertRowID: Int64) {
    self.changes = changes
    self.lastInsertRowID = lastInsertRowID
  }
}
public protocol SQLExecutor: Sendable {
  @discardableResult func exec(_ sql: String, _ params: SQLParams?) async throws -> SQLRunResult
  @discardableResult func execMany(_ sql: String, _ sets: [[SQLValue]]) async throws -> SQLRunResult
  func query(_ sql: String, _ params: SQLParams?) async throws -> [SQLRow]
}
extension SQLExecutor {
  @discardableResult public func exec(_ sql: String) async throws -> SQLRunResult {
    try await exec(sql, nil)
  }
  public func query(_ sql: String) async throws -> [SQLRow] { try await query(sql, nil) }
}

public struct LocalDBError: LocalizedError, Codable, Equatable {
  public enum Code: String, Codable, Sendable {
    case sql, closed, unavailable, invalid, unknown
    case quotaExceeded = "quota-exceeded"
    case schemaTooNew = "schema-too-new"
    case ownerChanged = "owner-changed"
  }
  public let code: Code
  public let message: String
  public let sqliteCode: Int32?
  public var errorDescription: String? { message }
  public init(_ code: Code, _ message: String, sqliteCode: Int32? = nil) {
    self.code = code
    self.message = message
    self.sqliteCode = sqliteCode
  }
  public init(sqliteCode: Int32, message: String) {
    self.init(
      sqliteCode & 0xff == SQLITE_FULL ? .quotaExceeded : .sql, message, sqliteCode: sqliteCode)
  }
  fileprivate static let closed = LocalDBError(
    .closed, "The local database handle or transaction has closed.")
}
public struct LocalDBMigration: Sendable {
  public let version: Int
  public let name: String
  public let statements: [String]
  public init(version: Int, name: String, statements: [String]) {
    self.version = version
    self.name = name
    self.statements = statements
  }
  public static func ordered(_ migrations: [Self]) throws -> [Self] {
    let ordered = migrations.sorted { $0.version < $1.version }
    var last = 0
    for migration in ordered {
      guard migration.version > last, migration.version <= Int32.max else {
        throw LocalDBError(.invalid, "Invalid or duplicate migration version \(migration.version).")
      }
      last = migration.version
    }
    return ordered
  }
}
public struct LocalDatabaseInfo: Sendable {
  public enum Backend: String, Sendable { case native, memory, opfs, indexeddb }
  public enum Role: String, Sendable { case owner, follower }
  public struct Attempt: Sendable {
    public let backend: Backend
    public let ms: Double
    public let error: String?
    public var ok: Bool { error == nil }
    public init(backend: Backend, ms: Double, error: String? = nil) {
      self.backend = backend
      self.ms = ms
      self.error = error
    }
  }
  public let name: String
  public let backend: Backend
  public let persistent: Bool
  public let engine: String
  public let fts5: Bool
  public let schemaVersion: Int
  public let role: Role
  public let attempts: [Attempt]
  public init(
    name: String, backend: Backend, persistent: Bool, engine: String, fts5: Bool,
    schemaVersion: Int, role: Role, attempts: [Attempt]
  ) {
    self.name = name
    self.backend = backend
    self.persistent = persistent
    self.engine = engine
    self.fts5 = fts5
    self.schemaVersion = schemaVersion
    self.role = role
    self.attempts = attempts
  }
}
public enum LocalDatabaseEvent: Sendable, Equatable {
  case ownerChanged(LocalDatabaseInfo.Role)
  case destroyed
}
public protocol LocalDatabase: SQLExecutor {
  var name: String { get }
  func transaction<T: Sendable>(_ body: @Sendable (any SQLExecutor) async throws -> T) async throws
    -> T
  func info() async throws -> LocalDatabaseInfo
  func subscribe() async throws -> AsyncStream<LocalDatabaseEvent>
  func close() async
  func destroy() async throws
}
public struct LocalStorageEstimate: Sendable {
  public let supported: Bool
  public let usage, quota: UInt64?
  public let persisted: Bool?
  public init(supported: Bool, usage: UInt64? = nil, quota: UInt64? = nil, persisted: Bool? = nil) {
    self.supported = supported
    self.usage = usage
    self.quota = quota
    self.persisted = persisted
  }
}
public protocol LocalDatabaseProvider: Sendable {
  func open(name: String, migrations: [LocalDBMigration]) async throws -> any LocalDatabase
  func destroy(name: String) async throws
  func estimate() async -> LocalStorageEstimate
  func requestPersistence() async -> (supported: Bool, persisted: Bool)
}
extension LocalDatabaseProvider {
  public func open(name: String) async throws -> any LocalDatabase {
    try await open(name: name, migrations: [])
  }
  public func estimate() async -> LocalStorageEstimate { .init(supported: false) }
  public func requestPersistence() async -> (supported: Bool, persisted: Bool) { (false, false) }
}
public enum LocalDatabaseBond {
  public static let key = Bond<any LocalDatabaseProvider>("local-database")
  public static func getProvider(_ registry: BondRegistry) async throws -> any LocalDatabaseProvider
  {
    guard let provider = await registry.getProvider(key) else {
      throw LocalDBError(.unavailable, "No local database provider is configured.")
    }
    return provider
  }
}

/// One connection per logical name. Persistent providers with the same path
/// share the same room in this process. A memory provider owns its own pool.
public struct SQLiteDatabaseProvider: LocalDatabaseProvider {
  private let directory: URL?
  private let pool: SQLitePool
  public init() {
    let root =
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".local/share")
    directory = root.appendingPathComponent("molecule", isDirectory: true)
    pool = .persistent
  }
  public init(directory: URL?, namespace: String = "molecule") throws {
    let value = namespace.trimmingCharacters(in: .whitespacesAndNewlines)
    guard Self.safe(value), directory?.isFileURL != false else {
      throw LocalDBError(.invalid, "Unsafe local database namespace or directory.")
    }
    self.directory = directory?.appendingPathComponent(value, isDirectory: true)
    pool = directory == nil ? SQLitePool() : .persistent
  }
  private static func safe(_ value: String) -> Bool {
    value.wholeMatch(of: /[a-z0-9_-]{1,64}/) != nil
  }
  public static func storageKey(_ name: String) throws -> String {
    guard !name.isEmpty, name.utf8.count <= 100 else {
      throw LocalDBError(.invalid, "Expected a name of 1 to 100 UTF-8 bytes.")
    }
    if safe(name) && !name.hasPrefix("x-") { return name }
    return "x-" + name.utf8.map { String(format: "%02x", $0) }.joined()
  }
  private func room(_ name: String) async throws -> SQLiteRoom {
    let key = try Self.storageKey(name)
    let file = directory?.standardizedFileURL.resolvingSymlinksInPath().appendingPathComponent(
      key + ".sqlite")
    return await pool.room(name: name, key: key, file: file)
  }
  public func open(name: String, migrations: [LocalDBMigration]) async throws -> any LocalDatabase {
    let ordered = try LocalDBMigration.ordered(migrations)
    let room = try await room(name)
    let id = try await room.open(ordered)
    return SQLiteHandle(room: room, id: id)
  }
  public func destroy(name: String) async throws { try await room(name).destroy() }
  public func estimate() async -> LocalStorageEstimate {
    guard let directory else { return .init(supported: false, persisted: false) }
    let fm = FileManager.default
    let files =
      (try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey])) ?? []
    let usage = files.reduce(UInt64(0)) { sum, url in
      sum + UInt64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
    }
    let attrs = try? fm.attributesOfFileSystem(forPath: directory.path)
    let free = (attrs?[.systemFreeSize] as? NSNumber)?.uint64Value
    return .init(
      supported: free != nil, usage: usage, quota: free.map { $0 + usage }, persisted: true)
  }
  public func requestPersistence() async -> (supported: Bool, persisted: Bool) {
    (false, directory != nil)
  }
  public func probe() async throws -> LocalDatabaseInfo {
    let handle = try await open(name: "probe-" + UUID().uuidString.lowercased())
    do {
      let result = try await handle.info()
      try await handle.destroy()
      return result
    } catch {
      try? await handle.destroy()
      throw error
    }
  }
}

private actor SQLitePool {
  static let persistent = SQLitePool()
  private struct WeakRoom { weak var room: SQLiteRoom? }
  private var disk: [String: WeakRoom] = [:]
  private var memory: [String: SQLiteRoom] = [:]
  func room(name: String, key: String, file: URL?) -> SQLiteRoom {
    if let file {
      if let room = disk[file.path]?.room { return room }
      disk = disk.filter { $0.value.room != nil }
      let room = SQLiteRoom(name: name, file: file)
      disk[file.path] = WeakRoom(room: room)
      return room
    }
    if let room = memory[key] { return room }
    let room = SQLiteRoom(name: name, file: nil)
    memory[key] = room
    return room
  }
}

private actor SQLiteRoom {
  typealias Stream = AsyncStream<LocalDatabaseEvent>
  nonisolated let name: String
  private let file: URL?
  private var handles: [UUID] = []
  private var streams: [UUID: [UUID: Stream.Continuation]] = [:]
  private var connection: SQLiteConnection?
  private var active: (id: UUID, token: UUID)?
  private var waiting: [CheckedContinuation<Void, Never>] = []
  @TaskLocal static var transactions: Set<UUID> = []
  init(name: String, file: URL?) {
    self.name = name
    self.file = file
  }

  private func pause() async throws {
    if let active, Self.transactions.contains(active.token) {
      throw LocalDBError(.invalid, "Use the transaction executor inside a transaction.")
    }
    await withCheckedContinuation { waiting.append($0) }
  }

  func open(_ migrations: [LocalDBMigration]) async throws -> UUID {
    while active != nil { try await pause() }
    try Task.checkCancellation()
    if connection == nil { connection = try SQLiteConnection(file: file) }
    guard let connection else { throw LocalDBError.closed }
    try connection.migrate(migrations)
    let id = UUID()
    handles.append(id)
    return id
  }
  /// Gate and execute in a single actor turn. A transaction can suspend
  /// between statements, but other handles cannot observe uncommitted rows.
  private func access<T: Sendable>(
    _ id: UUID, _ token: UUID?, _ work: (SQLiteConnection) throws -> T
  ) async throws -> T {
    if let token {
      guard active?.token == token, active?.id == id else { throw LocalDBError.closed }
    } else {
      while active != nil && handles.contains(id) { try await pause() }
    }
    try Task.checkCancellation()
    guard handles.contains(id), let connection, token == nil || connection.inTransaction else {
      throw LocalDBError.closed
    }
    return try work(connection)
  }
  func exec(_ id: UUID, _ token: UUID?, _ sql: String, _ params: SQLParams?) async throws
    -> SQLRunResult
  {
    try await access(id, token) { try $0.exec(sql, params) }
  }
  func execMany(_ id: UUID, _ token: UUID?, _ sql: String, _ sets: [[SQLValue]]) async throws
    -> SQLRunResult
  {
    try await access(id, token) { try $0.execMany(sql, sets) }
  }
  func query(_ id: UUID, _ token: UUID?, _ sql: String, _ params: SQLParams?) async throws
    -> [SQLRow]
  {
    try await access(id, token) { try $0.query(sql, params) }
  }
  func info(_ id: UUID) async throws -> LocalDatabaseInfo {
    try await access(id, nil) { db in
      .init(
        name: name, backend: db.attempt.backend, persistent: file != nil,
        engine: "SQLite " + String(cString: sqlite3_libversion()), fts5: db.fts5,
        schemaVersion: try db.version(), role: handles.first == id ? .owner : .follower,
        attempts: [db.attempt])
    }
  }

  func begin(_ id: UUID) async throws -> UUID {
    try await access(id, nil) { db in
      try db.control("BEGIN IMMEDIATE")
      let token = UUID()
      active = (id, token)
      return token
    }
  }
  func end(_ token: UUID, commit: Bool) throws {
    guard active?.token == token, let connection else { throw LocalDBError.closed }
    defer {
      if connection.inTransaction { try? connection.control("ROLLBACK") }
      active = nil
      let tasks = waiting
      waiting.removeAll()
      for task in tasks { task.resume() }
    }
    if commit {
      try Task.checkCancellation()
      guard connection.inTransaction else { throw LocalDBError.closed }
      try connection.control("COMMIT")
    }
  }
  func subscribe(_ id: UUID) throws -> Stream {
    guard handles.contains(id) else { throw LocalDBError.closed }
    let key = UUID()
    let (stream, continuation) = Stream.makeStream()
    streams[id, default: [:]][key] = continuation
    continuation.onTermination = { [weak self] _ in Task { await self?.remove(id, key) } }
    return stream
  }
  private func remove(_ id: UUID, _ key: UUID) { streams[id]?[key] = nil }

  func close(_ id: UUID) {
    guard let index = handles.firstIndex(of: id) else { return }
    if let active, active.id == id { try? end(active.token, commit: false) }
    handles.remove(at: index)
    if let listeners = streams.removeValue(forKey: id) {
      for listener in listeners.values { listener.finish() }
    }
    if index == 0, let owner = handles.first, let listeners = streams[owner] {
      for listener in listeners.values { listener.yield(.ownerChanged(.owner)) }
    }
    if handles.isEmpty && file != nil { connection = nil }
  }
  func destroy(_ id: UUID? = nil) throws {
    if let id, !handles.contains(id) { throw LocalDBError.closed }
    if let active { try? end(active.token, commit: false) }
    connection = nil
    handles.removeAll()
    for listeners in streams.values {
      for listener in listeners.values {
        listener.yield(.destroyed)
        listener.finish()
      }
    }
    streams.removeAll()
    if let file {
      for suffix in ["", "-wal", "-shm", "-journal"] {
        let path = file.path + suffix
        if FileManager.default.fileExists(atPath: path) {
          try FileManager.default.removeItem(atPath: path)
        }
      }
    }
  }
}

private struct SQLiteExecutor: SQLExecutor {
  let room: SQLiteRoom
  let id: UUID
  let token: UUID?
  func exec(_ sql: String, _ params: SQLParams?) async throws -> SQLRunResult {
    try await room.exec(id, token, sql, params)
  }
  func execMany(_ sql: String, _ sets: [[SQLValue]]) async throws -> SQLRunResult {
    try await room.execMany(id, token, sql, sets)
  }
  func query(_ sql: String, _ params: SQLParams?) async throws -> [SQLRow] {
    try await room.query(id, token, sql, params)
  }
}

private final class SQLiteHandle: LocalDatabase {
  let room: SQLiteRoom
  let id: UUID
  var name: String { room.name }
  init(room: SQLiteRoom, id: UUID) {
    self.room = room
    self.id = id
  }
  deinit { Task { [room, id] in await room.close(id) } }
  func exec(_ sql: String, _ params: SQLParams?) async throws -> SQLRunResult {
    try await room.exec(id, nil, sql, params)
  }
  func execMany(_ sql: String, _ sets: [[SQLValue]]) async throws -> SQLRunResult {
    try await room.execMany(id, nil, sql, sets)
  }
  func query(_ sql: String, _ params: SQLParams?) async throws -> [SQLRow] {
    try await room.query(id, nil, sql, params)
  }
  func transaction<T: Sendable>(_ body: @Sendable (any SQLExecutor) async throws -> T) async throws
    -> T
  {
    let token = try await room.begin(id)
    do {
      let result = try await SQLiteRoom.$transactions.withValue(
        SQLiteRoom.transactions.union([token])
      ) {
        try await body(SQLiteExecutor(room: room, id: id, token: token))
      }
      try await room.end(token, commit: true)
      return result
    } catch {
      try? await room.end(token, commit: false)
      throw error
    }
  }
  func close() async { await room.close(id) }
  func info() async throws -> LocalDatabaseInfo { try await room.info(id) }
  func subscribe() async throws -> AsyncStream<LocalDatabaseEvent> { try await room.subscribe(id) }
  func destroy() async throws { try await room.destroy(id) }
}

/// Only SQLiteRoom can reach the connection. No raw SQLite pointer or
/// statement crosses an actor boundary or survives an asynchronous call.
private final class SQLiteConnection {
  private let db: OpaquePointer
  private(set) var fts5 = false
  private(set) var attempt = LocalDatabaseInfo.Attempt(backend: .memory, ms: 0)
  private var transient: sqlite3_destructor_type {
    unsafeBitCast(-1, to: sqlite3_destructor_type.self)
  }
  var inTransaction: Bool { sqlite3_get_autocommit(db) == 0 }

  init(file: URL?) throws {
    let start = ProcessInfo.processInfo.systemUptime
    if let file {
      try FileManager.default.createDirectory(
        at: file.deletingLastPathComponent(), withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
    }
    var pointer: OpaquePointer?
    let code = sqlite3_open_v2(
      file?.path ?? ":memory:", &pointer,
      SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil)
    guard code == SQLITE_OK, let pointer else {
      sqlite3_close_v2(pointer)
      throw LocalDBError(.unavailable, "Cannot open local SQLite database.", sqliteCode: code)
    }
    db = pointer
    sqlite3_extended_result_codes(db, 1)
    sqlite3_busy_timeout(db, 5000)
    try control("PRAGMA foreign_keys=ON")
    // Write to main, then roll back so a probe leaves no schema or user data.
    try control("BEGIN IMMEDIATE")
    defer { if inTransaction { try? control("ROLLBACK") } }
    let table = "_probe_" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
    try control("CREATE TABLE \(table)(value INTEGER); INSERT INTO \(table) VALUES (37)")
    guard try query("SELECT value FROM \(table)", nil).first?["value"] == .integer(37) else {
      throw LocalDBError(.unavailable, "SQLite failed its read-back check.")
    }
    try control("ROLLBACK")
    do {
      try control("CREATE VIRTUAL TABLE temp._fts_probe USING fts5(value)")
      try control("DROP TABLE temp._fts_probe")
      fts5 = true
    } catch let error as LocalDBError where error.code == .sql { fts5 = false }
    attempt = .init(
      backend: file == nil ? .memory : .native,
      ms: (ProcessInfo.processInfo.systemUptime - start) * 1000)
  }
  deinit { sqlite3_close_v2(db) }
  private func failure() -> LocalDBError {
    LocalDBError(
      sqliteCode: sqlite3_extended_errcode(db), message: String(cString: sqlite3_errmsg(db)))
  }
  func control(_ sql: String) throws {
    guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw failure() }
  }
  private func atomic<T>(_ work: () throws -> T) throws -> T {
    try control("BEGIN IMMEDIATE")
    do {
      let result = try work()
      try control("COMMIT")
      return result
    } catch {
      if inTransaction { try? control("ROLLBACK") }
      throw error
    }
  }
  func version() throws -> Int {
    guard case .integer(let version) = try query("PRAGMA user_version", nil).first?["user_version"]
    else { throw LocalDBError(.sql, "Missing schema version.") }
    return Int(version)
  }
  func migrate(_ steps: [LocalDBMigration]) throws {
    guard let newest = steps.last?.version else { return }
    let current = try version()
    guard current <= newest else {
      throw LocalDBError(.schemaTooNew, "Schema \(current) exceeds supported version \(newest).")
    }
    for step in steps where step.version > current {
      do {
        try atomic {
          let lockedVersion = try version()
          guard lockedVersion <= newest else {
            throw LocalDBError(.schemaTooNew, "Schema upgraded by another process.")
          }
          guard lockedVersion < step.version else { return }
          for sql in step.statements { _ = try exec(sql, nil) }
          try control("PRAGMA user_version = \(step.version)")
        }
      } catch let error as LocalDBError {
        throw LocalDBError(
          error.code, "Migration \(step.version) \"\(step.name)\" failed: \(error.message)",
          sqliteCode: error.sqliteCode)
      }
    }
  }

  /// SQLite parses tails, so semicolons in strings and triggers stay intact.
  /// Only the driver may finish a transaction or switch database files.
  private func prepare(
    _ sql: String, multiple: Bool = false, _ body: (OpaquePointer) throws -> Void
  ) throws {
    guard !sql.utf8.contains(0) else { throw LocalDBError(.invalid, "Unexpected NUL in SQL.") }
    let result = sqlite3_set_authorizer(
      db,
      { _, code, _, _, _, _ in
        switch code {
        case SQLITE_TRANSACTION, SQLITE_SAVEPOINT, SQLITE_ATTACH, SQLITE_DETACH: return SQLITE_DENY
        default: return SQLITE_OK
        }
      }, nil)
    guard result == SQLITE_OK else { throw failure() }
    defer { sqlite3_set_authorizer(db, nil, nil) }
    try sql.withCString { start in
      var cursor = start
      var count = 0
      while cursor.pointee != 0 {
        var statement: OpaquePointer?
        var next: UnsafePointer<CChar>?
        guard sqlite3_prepare_v2(db, cursor, -1, &statement, &next) == SQLITE_OK, let next,
          next > cursor
        else { throw failure() }
        cursor = next
        guard let statement else { continue }
        defer { sqlite3_finalize(statement) }
        count += 1
        if !multiple
          && !String(cString: cursor).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
          // A comment or trailing separator is harmless, a second statement is not.
          var tail: OpaquePointer?
          defer { sqlite3_finalize(tail) }
          guard sqlite3_prepare_v2(db, cursor, -1, &tail, nil) == SQLITE_OK, tail == nil else {
            throw LocalDBError(.invalid, "Expected exactly one SQL statement.")
          }
          try body(statement)
          break
        }
        try body(statement)
      }
      if count == 0 { throw LocalDBError(.invalid, "Empty SQL statement.") }
    }
  }
  private func bind(_ statement: OpaquePointer, _ params: SQLParams?) throws {
    let count = Int(sqlite3_bind_parameter_count(statement))
    let invalid = LocalDBError(.invalid, "SQL parameter names or count do not match.")
    switch params {
    case nil: guard count == 0 else { throw invalid }
    case .positional(let values):
      guard count == values.count else { throw invalid }
      for (index, value) in values.enumerated() { try bind(statement, Int32(index + 1), value) }
    case .named(let values):
      guard count == values.count else { throw invalid }
      for (name, value) in values {
        guard !name.utf8.contains(0) else { throw invalid }
        let index = sqlite3_bind_parameter_index(statement, name)
        guard index > 0 else { throw invalid }
        try bind(statement, index, value)
      }
    }
  }
  private func bind(_ statement: OpaquePointer, _ index: Int32, _ value: SQLValue) throws {
    let code: Int32
    switch value {
    case .null: code = sqlite3_bind_null(statement, index)
    case .integer(let value): code = sqlite3_bind_int64(statement, index, value)
    case .real(let value): code = sqlite3_bind_double(statement, index, value)
    case .text(let value):
      guard let size = Int32(exactly: value.utf8.count) else {
        throw LocalDBError(.invalid, "Text too large.")
      }
      code = value.withCString { sqlite3_bind_text(statement, index, $0, size, transient) }
    case .blob(let data):
      guard let size = Int32(exactly: data.count) else {
        throw LocalDBError(.invalid, "Blob too large.")
      }
      code =
        data.isEmpty
        ? sqlite3_bind_zeroblob(statement, index, 0)
        : data.withUnsafeBytes {
          sqlite3_bind_blob(statement, index, $0.baseAddress, size, transient)
        }
    }
    guard code == SQLITE_OK else { throw failure() }
  }
  private func column(_ statement: OpaquePointer, _ index: Int32) -> SQLValue {
    switch sqlite3_column_type(statement, index) {
    case SQLITE_INTEGER: return .integer(sqlite3_column_int64(statement, index))
    case SQLITE_FLOAT: return .real(sqlite3_column_double(statement, index))
    case SQLITE_TEXT:
      let text = sqlite3_column_text(statement, index)
      let count = Int(sqlite3_column_bytes(statement, index))
      return .text(String(decoding: UnsafeBufferPointer(start: text, count: count), as: UTF8.self))
    case SQLITE_BLOB:
      guard let bytes = sqlite3_column_blob(statement, index) else { return .blob(Data()) }
      return .blob(Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, index))))
    default: return .null
    }
  }
  private func run(_ statement: OpaquePointer, _ params: SQLParams?, row: ((SQLRow) -> Void)? = nil)
    throws -> Int
  {
    try bind(statement, params)
    let before = sqlite3_total_changes(db)
    while true {
      switch sqlite3_step(statement) {
      case SQLITE_DONE: return sqlite3_total_changes(db) == before ? 0 : Int(sqlite3_changes(db))
      case SQLITE_ROW:
        if let row {
          var values: SQLRow = [:]
          for index in 0..<sqlite3_column_count(statement) {
            values[String(cString: sqlite3_column_name(statement, index))] = column(
              statement, index)
          }
          row(values)
        }
      default: throw failure()
      }
    }
  }
  func query(_ sql: String, _ params: SQLParams?) throws -> [SQLRow] {
    var rows: [SQLRow] = []
    try prepare(sql) { statement in _ = try run(statement, params) { rows.append($0) } }
    return rows
  }
  func exec(_ sql: String, _ params: SQLParams?) throws -> SQLRunResult {
    var changes = 0
    try prepare(sql, multiple: params == nil) { changes += try run($0, params) }
    return .init(changes: changes, lastInsertRowID: sqlite3_last_insert_rowid(db))
  }
  func execMany(_ sql: String, _ sets: [[SQLValue]]) throws -> SQLRunResult {
    func batch() throws -> SQLRunResult {
      var changes = 0
      try prepare(sql) { statement in
        for set in sets {
          try Task.checkCancellation()
          sqlite3_reset(statement)
          sqlite3_clear_bindings(statement)
          changes += try run(statement, .positional(set))
        }
      }
      return .init(changes: changes, lastInsertRowID: sqlite3_last_insert_rowid(db))
    }
    return try inTransaction ? batch() : atomic(batch)
  }
}
