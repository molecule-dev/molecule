package dev.molecule

import java.nio.file.Files
import java.nio.file.Path
import java.sql.DriverManager
import java.sql.PreparedStatement
import java.sql.SQLException
import java.sql.Statement

class SqliteDatabase(
  private val path: String,
  override val name: String = path,
) : ManagedLocalDatabase,
  MigrationTarget {
  private val connection = DriverManager.getConnection("jdbc:sqlite:$path")
  private val listeners = mutableListOf<(LocalDatabaseEvent) -> Unit>()
  private var closed = false

  private fun ensureOpen() {
    if (closed || connection.isClosed) {
      throw LocalDbError(LocalDbErrorCode.Closed, "Local database '$name' is closed")
    }
  }

  private fun <T> mapSqlError(block: () -> T): T =
    try {
      block()
    } catch (e: LocalDbError) {
      throw e
    } catch (e: SQLException) {
      throw toLocalDbError(e, e.errorCode, LocalDbErrorCode.IoError)
    }

  private fun <T> statement(
    sql: String,
    params: Array<out Any?>,
    block: (PreparedStatement) -> T,
  ): T {
    ensureOpen()
    return mapSqlError {
      connection.prepareStatement(sql).use { stmt ->
        params.forEachIndexed { index, value -> stmt.setObject(index + 1, value) }
        block(stmt)
      }
    }
  }

  @Synchronized
  override fun exec(
    sql: String,
    vararg params: Any?,
  ): Int = execRun(sql, *params).changes

  @Synchronized
  override fun execRun(
    sql: String,
    vararg params: Any?,
  ): SqlRunResult {
    ensureOpen()
    return mapSqlError {
      if (params.isEmpty()) {
        val statements = splitSqlStatements(sql)
        if (statements.size > 1) {
          var totalChanges = 0
          connection.createStatement().use { stmt ->
            for (single in statements) {
              stmt.execute(single)
              val count = stmt.updateCount
              if (count > 0) totalChanges += count
            }
          }
          return@mapSqlError SqlRunResult(changes = totalChanges, lastInsertRowId = readLastInsertRowId())
        }
      }
      val changes = statement(sql, params) { it.executeUpdate() }
      SqlRunResult(changes = changes, lastInsertRowId = readLastInsertRowId())
    }
  }

  @Synchronized
  override fun execNamed(
    sql: String,
    params: Map<String, Any?>,
  ): SqlRunResult {
    val (rewritten, ordered) = rewriteNamedSqlParams(sql, params)
    return execRun(rewritten, *ordered.toTypedArray())
  }

  @Synchronized
  override fun execMany(
    sql: String,
    paramSets: List<List<Any?>>,
  ): List<SqlRunResult> {
    ensureOpen()
    if (paramSets.isEmpty()) return emptyList()
    val run: () -> List<SqlRunResult> = {
      mapSqlError {
        connection.prepareStatement(sql, Statement.RETURN_GENERATED_KEYS).use { stmt ->
          paramSets.map { params ->
            stmt.clearParameters()
            params.forEachIndexed { index, value -> stmt.setObject(index + 1, value) }
            val changes = stmt.executeUpdate()
            SqlRunResult(changes = changes, lastInsertRowId = readLastInsertRowId())
          }
        }
      }
    }
    return if (connection.autoCommit) transaction { run() } else run()
  }

  private fun readLastInsertRowId(): Long =
    try {
      connection.createStatement().use { st ->
        st.executeQuery("SELECT last_insert_rowid()").use { rs ->
          if (rs.next()) rs.getLong(1) else 0L
        }
      }
    } catch (_: Throwable) {
      0L
    }

  @Synchronized
  override fun query(
    sql: String,
    vararg params: Any?,
  ): List<Map<String, Any?>> =
    statement(sql, params) { stmt ->
      stmt.executeQuery().use { rows ->
        val columns = (1..rows.metaData.columnCount).associateBy { rows.metaData.getColumnLabel(it) }
        buildList {
          while (rows.next()) add(columns.mapValues { rows.getObject(it.value) })
        }
      }
    }

  @Synchronized
  override fun <T> transaction(action: LocalDatabase.() -> T): T {
    ensureOpen()
    check(connection.autoCommit) { "Nested transactions are not supported" }
    connection.autoCommit = false
    try {
      return action().also { connection.commit() }
    } catch (failure: Throwable) {
      connection.rollback()
      throw failure
    } finally {
      connection.autoCommit = true
    }
  }

  @Synchronized
  override fun getUserVersion(): Int {
    val row = query("PRAGMA user_version").firstOrNull() ?: return 0
    return (row.values.firstOrNull() as? Number)?.toInt() ?: 0
  }

  @Synchronized
  override fun setUserVersion(version: Int) {
    execRun("PRAGMA user_version = $version")
  }

  override fun <T> inTransaction(block: () -> T): T = transaction { block() }

  override fun executeMigrationSql(sql: String) {
    execRun(sql)
  }

  @Synchronized
  override fun info(): LocalDatabaseInfo {
    ensureOpen()
    return LocalDatabaseInfo(
      name = name,
      backend = "sqlite-jdbc",
      persistent = path != ":memory:",
      engine = "sqlite",
      fts5 = true,
      schemaVersion = getUserVersion(),
      role = "owner",
    )
  }

  override fun subscribe(listener: (LocalDatabaseEvent) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  @Synchronized
  override fun destroy() {
    close()
    listeners.toList().forEach { it(LocalDatabaseEvent.Destroyed) }
    listeners.clear()
  }

  @Synchronized
  override fun close() {
    if (!closed) {
      closed = true
      connection.close()
    }
  }
}

class SqliteLocalDatabaseProvider(
  private val directory: Path,
) : LocalDatabaseProvider {
  override suspend fun open(options: OpenLocalDatabaseOptions): ManagedLocalDatabase {
    Files.createDirectories(directory)
    val safeName = options.name.replace(Regex("[^a-zA-Z0-9._-]"), "_")
    val dbPath = directory.resolve("$safeName.sqlite").toString()
    val db = SqliteDatabase(dbPath, options.name)
    if (options.migrations.isNotEmpty()) {
      runMigrations(db, options.migrations)
    }
    return db
  }

  override suspend fun destroy(name: String) {
    val safeName = name.replace(Regex("[^a-zA-Z0-9._-]"), "_")
    Files.deleteIfExists(directory.resolve("$safeName.sqlite"))
  }

  override suspend fun estimate(): LocalStorageEstimate {
    val usage =
      if (Files.isDirectory(directory)) {
        Files.list(directory).use { stream ->
          stream.filter { Files.isRegularFile(it) }.mapToLong { Files.size(it) }.sum()
        }
      } else {
        0L
      }
    return LocalStorageEstimate(usageBytes = usage, quotaBytes = Files.getFileStore(directory).usableSpace)
  }

  override suspend fun requestPersistence(): Boolean = true
}
