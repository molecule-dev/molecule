@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlin.time.Clock
import kotlin.time.TimeSource

// ============================================================================
// 25. @molecule/app-local-database-sqlite-wasm
// ============================================================================

private val SQLITE_WASM_SAFE_REGEX = Regex("^[a-z0-9_-]{1,64}$")

enum class SqliteWasmBackend(
  val wire: String,
) {
  Opfs("opfs"),
  IndexedDb("indexeddb"),
  Memory("memory"),
}

data class SqliteWasmSimulation(
  val opfsBlocked: Boolean = false,
  val indexedDbBlocked: Boolean = false,
  val fts5Supported: Boolean = true,
  val persistentGranted: Boolean = true,
  val usageBytes: Long = 0L,
  val quotaBytes: Long = 100L * 1024L * 1024L,
)

data class SqliteWasmProviderOptions(
  val namespace: String = "molecule",
  val backends: List<SqliteWasmBackend> =
    listOf(
      SqliteWasmBackend.Opfs,
      SqliteWasmBackend.IndexedDb,
      SqliteWasmBackend.Memory,
    ),
  val supersede: Boolean = true,
  val simulation: SqliteWasmSimulation = SqliteWasmSimulation(),
)

fun validateSqliteNamespace(namespace: String): String {
  val trimmed = namespace.trim()
  if (trimmed.isEmpty() || !SQLITE_WASM_SAFE_REGEX.matches(trimmed)) {
    throw LocalDbError(
      LocalDbErrorCode.Invalid,
      "SQLite WASM database provider requires a non-empty namespace matching /^[a-z0-9_-]{1,64}\$/.",
    )
  }
  return trimmed
}

fun sqliteStorageKey(name: String): String {
  if (name.isEmpty()) {
    throw LocalDbError(LocalDbErrorCode.Invalid, "A local database needs a non-empty name.")
  }
  if (SQLITE_WASM_SAFE_REGEX.matches(name) && !name.startsWith("x-")) {
    return name
  }
  val bytes = name.encodeToByteArray()
  if (bytes.size > 100) {
    throw LocalDbError(LocalDbErrorCode.Invalid, "The local database name is too long.")
  }
  val hex =
    buildString(bytes.size * 2) {
      for (b in bytes) {
        append((b.toInt() and 0xFF).toString(16).padStart(2, '0'))
      }
    }
  return "x-$hex"
}

data class DatabaseResourceNames(
  val key: String,
  val opfsRoot: String,
  val opfsSqliteDir: String,
  val opfsVfs: String,
  val idbSqlite: String,
  val ownerLock: String,
  val control: String,
) {
  fun clientLock(clientId: String): String = "$opfsRoot:$key:client:$clientId"

  fun channel(clientId: String): String = "$opfsRoot:$key:client:$clientId"
}

fun databaseNamesFor(
  namespace: String,
  name: String,
): DatabaseResourceNames {
  val ns = validateSqliteNamespace(namespace)
  val key = sqliteStorageKey(name)
  val base = "$ns:$key"
  return DatabaseResourceNames(
    key = key,
    opfsRoot = ns,
    opfsSqliteDir = "/$ns/$key/sqlite",
    opfsVfs = "sahpool-$ns-$key",
    idbSqlite = "$base:sqlite",
    ownerLock = "$base:owner",
    control = "$base:control",
  )
}

data class SqliteStorageFeatures(
  val opfs: Boolean,
  val indexedDb: Boolean,
  val memory: Boolean,
  val fts5: Boolean,
  val webLocks: Boolean = true,
  val broadcastChannel: Boolean = true,
)

data class SqliteStorageProbe(
  val backend: SqliteWasmBackend,
  val persistent: Boolean,
  val fts5: Boolean,
  val features: SqliteStorageFeatures,
  val estimate: LocalStorageEstimate?,
)

sealed interface SqliteWasmControlMessage {
  data class Who(
    val clientId: String,
  ) : SqliteWasmControlMessage

  data class Owner(
    val ownerId: String,
    val backend: SqliteWasmBackend,
  ) : SqliteWasmControlMessage

  data class Join(
    val clientId: String,
  ) : SqliteWasmControlMessage

  data class Destroyed(
    val name: String,
  ) : SqliteWasmControlMessage
}

enum class SqliteRpcOp(
  val wire: String,
) {
  Exec("exec"),
  ExecMany("execMany"),
  Query("query"),
  Begin("begin"),
  Commit("commit"),
  Rollback("rollback"),
  Info("info"),
  Destroy("destroy"),
}

data class SqliteRpcRequest(
  val id: Long,
  val clientId: String,
  val op: SqliteRpcOp,
  val sql: String? = null,
  val params: List<Any?> = emptyList(),
  val paramSets: List<List<Any?>> = emptyList(),
  val txId: String? = null,
)

data class SqliteRpcResponse(
  val id: Long,
  val ok: Boolean,
  val changes: Int = 0,
  val lastInsertRowId: Long = 0L,
  val rows: List<Map<String, Any?>> = emptyList(),
  val batchResults: List<SqlRunResult> = emptyList(),
  val txId: String? = null,
  val info: LocalDatabaseInfo? = null,
  val error: WireError? = null,
)

private class InMemorySqlEngine {
  internal class Table(
    val columns: MutableList<String>,
    val rows: MutableList<MutableMap<String, Any?>> = mutableListOf(),
    val primaryKey: String? = null,
  ) {
    fun snapshot(): Table =
      Table(
        columns = columns.toMutableList(),
        rows = rows.map { it.toMutableMap() }.toMutableList(),
        primaryKey = primaryKey,
      )
  }

  private val tables = linkedMapOf<String, Table>()
  var userVersion: Int = 0
  private var rowIdCounter: Long = 0L

  fun createSavepoint(): SqliteSavepoint =
    SqliteSavepoint(
      userVersion = userVersion,
      rowIdCounter = rowIdCounter,
      tables = tables.mapValues { (_, t) -> t.snapshot() },
    )

  fun restoreSavepoint(savepoint: SqliteSavepoint) {
    userVersion = savepoint.userVersion
    rowIdCounter = savepoint.rowIdCounter
    tables.clear()
    for ((k, v) in savepoint.tables) {
      tables[k] = v.snapshot()
    }
  }

  inner class SqliteSavepoint(
    val userVersion: Int,
    val rowIdCounter: Long,
    val tables: Map<String, Table>,
  )

  fun execSingle(
    sql: String,
    params: List<Any?>,
  ): SqlRunResult {
    val trimmed = sql.trim().trimEnd(';').trim()
    if (trimmed.isEmpty()) return SqlRunResult(0, 0L)
    val upper = trimmed.uppercase()

    if (upper.startsWith("PRAGMA USER_VERSION")) {
      val eqIdx = trimmed.indexOf('=')
      if (eqIdx >= 0) {
        val rawVal = trimmed.substring(eqIdx + 1).trim()
        val parsed =
          if (rawVal == "?") {
            (params.firstOrNull() as? Number)?.toInt() ?: rawVal.toIntOrNull()
          } else {
            rawVal.toIntOrNull()
          }
            ?: throw LocalDbError(LocalDbErrorCode.Invalid, "Invalid user_version pragma: $sql")
        userVersion = parsed
      }
      return SqlRunResult(0, 0L)
    }

    val createMatch =
      Regex(
        """^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*\((.+)\)$""",
        setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
      ).matchEntire(trimmed)
    if (createMatch != null) {
      val tableName = createMatch.groupValues[1].lowercase()
      val colsSpec = createMatch.groupValues[2]
      if (tableName !in tables) {
        val cols = mutableListOf<String>()
        var pk: String? = null
        for (part in splitTopLevelComma(colsSpec)) {
          val tokens = part.trim().split(Regex("""\s+"""))
          if (tokens.isEmpty()) continue
          val first = tokens[0].trim('"', '`')
          if (first.uppercase() in setOf("PRIMARY", "UNIQUE", "FOREIGN", "CHECK", "CONSTRAINT")) continue
          cols += first
          if (part.uppercase().contains("PRIMARY KEY")) {
            pk = first
          }
        }
        tables[tableName] = Table(cols, primaryKey = pk)
      }
      return SqlRunResult(0, 0L)
    }

    val dropMatch =
      Regex(
        """^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?$""",
        RegexOption.IGNORE_CASE,
      ).matchEntire(trimmed)
    if (dropMatch != null) {
      tables.remove(dropMatch.groupValues[1].lowercase())
      return SqlRunResult(0, 0L)
    }

    val insertMatch =
      Regex(
        """^INSERT\s+(OR\s+REPLACE\s+)?INTO\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*(?:\(([^)]+)\))?\s*VALUES\s*\((.+)\)$""",
        setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
      ).matchEntire(trimmed)
    if (insertMatch != null) {
      val orReplace = insertMatch.groupValues[1].isNotBlank()
      val tableName = insertMatch.groupValues[2].lowercase()
      val table =
        tables[tableName]
          ?: throw LocalDbError(LocalDbErrorCode.Invalid, "No such table: $tableName")
      val colNames =
        insertMatch.groupValues[3]
          .takeIf { it.isNotBlank() }
          ?.split(',')
          ?.map { it.trim().trim('"', '`') }
          ?: table.columns
      val valueTokens = splitTopLevelComma(insertMatch.groupValues[4])
      var paramIdx = 0
      val row = linkedMapOf<String, Any?>()
      for (col in table.columns) row[col] = null
      for (i in colNames.indices) {
        val raw = valueTokens.getOrNull(i)?.trim() ?: "NULL"
        val resolved =
          if (raw == "?") {
            params.getOrNull(paramIdx++)
          } else {
            parseSqlLiteral(raw)
          }
        row[colNames[i]] = resolved
      }
      val pk = table.primaryKey
      if (pk != null && row[pk] != null) {
        val existingIdx = table.rows.indexOfFirst { it[pk] == row[pk] }
        if (existingIdx >= 0) {
          if (orReplace) {
            table.rows[existingIdx] = row
            rowIdCounter++
            return SqlRunResult(1, rowIdCounter)
          } else {
            throw LocalDbError(LocalDbErrorCode.Invalid, "UNIQUE constraint failed: $tableName.$pk")
          }
        }
      }
      table.rows += row
      rowIdCounter++
      return SqlRunResult(1, rowIdCounter)
    }

    val updateMatch =
      Regex(
        """^UPDATE\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s+SET\s+(.+?)(?:\s+WHERE\s+(.+))?$""",
        setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
      ).matchEntire(trimmed)
    if (updateMatch != null) {
      val tableName = updateMatch.groupValues[1].lowercase()
      val table =
        tables[tableName]
          ?: throw LocalDbError(LocalDbErrorCode.Invalid, "No such table: $tableName")
      val assignments = splitTopLevelComma(updateMatch.groupValues[2])
      var paramIdx = 0
      val updates = mutableListOf<Pair<String, Any?>>()
      for (assignment in assignments) {
        val eq = assignment.indexOf('=')
        if (eq < 0) continue
        val col = assignment.substring(0, eq).trim().trim('"', '`')
        val rhs = assignment.substring(eq + 1).trim()
        val value = if (rhs == "?") params.getOrNull(paramIdx++) else parseSqlLiteral(rhs)
        updates += col to value
      }
      val whereClause = updateMatch.groupValues[3].trim()
      val whereParams = params.drop(paramIdx)
      var count = 0
      for (row in table.rows) {
        if (whereClause.isEmpty() || matchesWhere(row, whereClause, whereParams)) {
          for ((col, value) in updates) row[col] = value
          count++
        }
      }
      return SqlRunResult(count, 0L)
    }

    val deleteMatch =
      Regex(
        """^DELETE\s+FROM\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?(?:\s+WHERE\s+(.+))?$""",
        setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
      ).matchEntire(trimmed)
    if (deleteMatch != null) {
      val tableName = deleteMatch.groupValues[1].lowercase()
      val table =
        tables[tableName]
          ?: throw LocalDbError(LocalDbErrorCode.Invalid, "No such table: $tableName")
      val whereClause = deleteMatch.groupValues[2].trim()
      val before = table.rows.size
      if (whereClause.isEmpty()) {
        table.rows.clear()
      } else {
        table.rows.removeAll { matchesWhere(it, whereClause, params) }
      }
      return SqlRunResult(before - table.rows.size, 0L)
    }

    throw LocalDbError(LocalDbErrorCode.Invalid, "Unsupported SQL statement: $trimmed")
  }

  fun query(
    sql: String,
    params: List<Any?>,
  ): List<Map<String, Any?>> {
    val trimmed = sql.trim().trimEnd(';').trim()
    if (trimmed.uppercase().startsWith("PRAGMA USER_VERSION")) {
      return listOf(mapOf("user_version" to userVersion))
    }
    val selectMatch =
      Regex(
        """^SELECT\s+(.+?)\s+FROM\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+(.+))?$""",
        setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
      ).matchEntire(trimmed)
        ?: throw LocalDbError(LocalDbErrorCode.Invalid, "Unsupported SELECT query: $trimmed")
    val selectCols = selectMatch.groupValues[1].trim()
    val tableName = selectMatch.groupValues[2].lowercase()
    val whereClause = selectMatch.groupValues[3].trim()
    val orderClause = selectMatch.groupValues[4].trim()
    val table =
      tables[tableName]
        ?: throw LocalDbError(LocalDbErrorCode.Invalid, "No such table: $tableName")

    var filtered =
      if (whereClause.isEmpty()) {
        table.rows.toList()
      } else {
        table.rows.filter { matchesWhere(it, whereClause, params) }
      }

    if (orderClause.isNotEmpty()) {
      val parts = orderClause.split(Regex("""\s+"""))
      val orderCol = parts[0].trim('"', '`')
      val desc = parts.getOrNull(1)?.equals("DESC", ignoreCase = true) == true
      filtered =
        filtered.sortedWith { a, b ->
          val cmp = compareValues(a[orderCol]?.toString(), b[orderCol]?.toString())
          if (desc) -cmp else cmp
        }
    }

    if (selectCols == "*") {
      return filtered.map { it.toMap() }
    }
    if (selectCols.uppercase().startsWith("COUNT(")) {
      val alias =
        Regex("""AS\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?""", RegexOption.IGNORE_CASE)
          .find(selectCols)
          ?.groupValues
          ?.get(1) ?: "count"
      return listOf(mapOf(alias to filtered.size))
    }
    val requested = splitTopLevelComma(selectCols).map { it.trim().trim('"', '`') }
    return filtered.map { row ->
      val out = linkedMapOf<String, Any?>()
      for (col in requested) out[col] = row[col]
      out
    }
  }

  private fun matchesWhere(
    row: Map<String, Any?>,
    whereClause: String,
    params: List<Any?>,
  ): Boolean {
    val conditions = whereClause.split(Regex("""\s+AND\s+""", RegexOption.IGNORE_CASE))
    var paramIdx = 0
    for (cond in conditions) {
      val eq = cond.indexOf('=')
      if (eq < 0) continue
      val col = cond.substring(0, eq).trim().trim('"', '`')
      val rhs = cond.substring(eq + 1).trim()
      val expected = if (rhs == "?") params.getOrNull(paramIdx++) else parseSqlLiteral(rhs)
      val actual = row[col]
      if (actual != expected && actual?.toString() != expected?.toString()) {
        return false
      }
    }
    return true
  }

  private fun splitTopLevelComma(text: String): List<String> {
    val out = mutableListOf<String>()
    val sb = StringBuilder()
    var inSingle = false
    var depth = 0
    for (ch in text) {
      when {
        ch == '\'' -> {
          inSingle = !inSingle
          sb.append(ch)
        }
        !inSingle && ch == '(' -> {
          depth++
          sb.append(ch)
        }
        !inSingle && ch == ')' -> {
          depth--
          sb.append(ch)
        }
        !inSingle && depth == 0 && ch == ',' -> {
          out += sb.toString().trim()
          sb.clear()
        }
        else -> sb.append(ch)
      }
    }
    if (sb.isNotEmpty()) out += sb.toString().trim()
    return out
  }

  private fun parseSqlLiteral(raw: String): Any? {
    val trimmed = raw.trim()
    if (trimmed.equals("NULL", ignoreCase = true)) return null
    if (trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
      return trimmed.substring(1, trimmed.length - 1).replace("''", "'")
    }
    trimmed.toLongOrNull()?.let { return it }
    trimmed.toDoubleOrNull()?.let { return it }
    return trimmed
  }
}

class SqliteWasmDatabaseProvider(
  val options: SqliteWasmProviderOptions = SqliteWasmProviderOptions(),
) : LocalDatabaseProvider {
  val namespace: String = validateSqliteNamespace(options.namespace)
  private val controlMessages = mutableListOf<SqliteWasmControlMessage>()
  private val rpcHistory = mutableListOf<SqliteRpcRequest>()
  private val idbBackups = mutableSetOf<String>()
  private val activeCoordinators = linkedMapOf<String, DbCoordinator>()
  private var clientCounter = 0L
  private var rpcCounter = 0L
  private var txCounter = 0L

  val controlLog: List<SqliteWasmControlMessage> get() = controlMessages.toList()
  val rpcLog: List<SqliteRpcRequest> get() = rpcHistory.toList()

  /** Seeds a simulated prior IndexedDB copy to exercise `supersede` semantics. */
  fun seedPriorIndexedDbCopy(name: String) {
    val names = databaseNamesFor(namespace, name)
    idbBackups += names.idbSqlite
  }

  fun hasIndexedDbCopy(name: String): Boolean = databaseNamesFor(namespace, name).idbSqlite in idbBackups

  fun isOwnerLockHeld(name: String): Boolean = activeCoordinators[name]?.ownerLockHeld == true

  fun wasDestroyBroadcastBeforeLockRelease(name: String): Boolean = lastDestroyOrdering[name] == true

  private val lastDestroyOrdering = mutableMapOf<String, Boolean>()

  private inner class DbCoordinator(
    val dbName: String,
    val resourceNames: DatabaseResourceNames,
    val backend: SqliteWasmBackend,
    val attempts: Int,
    val supersededBackends: MutableList<String>,
    val ownerClientId: String,
  ) {
    val engine = InMemorySqlEngine()
    val handles = mutableListOf<SqliteWasmHandle>()
    var ownerLockHeld: Boolean = true
    var destroyed: Boolean = false
    var activeTxId: String? = null
    var activeTxOwnerClientId: String? = null
    var activeSavepoint: InMemorySqlEngine.SqliteSavepoint? = null

    fun currentInfo(role: String): LocalDatabaseInfo =
      LocalDatabaseInfo(
        name = dbName,
        backend = backend.wire,
        persistent = backend != SqliteWasmBackend.Memory,
        engine = "sqlite-wasm",
        fts5 = options.simulation.fts5Supported,
        schemaVersion = engine.userVersion,
        role = role,
        attempts = attempts,
        supersededBackends = supersededBackends.toList(),
      )

    fun handleRpc(req: SqliteRpcRequest): SqliteRpcResponse {
      rpcHistory += req
      if (destroyed) {
        return SqliteRpcResponse(
          id = req.id,
          ok = false,
          error = toWire(LocalDbError(LocalDbErrorCode.Closed, "Database '$dbName' has been destroyed.")),
        )
      }
      if (req.txId != null && (activeTxId != req.txId || activeTxOwnerClientId != req.clientId)) {
        return SqliteRpcResponse(
          id = req.id,
          ok = false,
          error =
            toWire(
              LocalDbError(
                LocalDbErrorCode.Invalid,
                "Transaction '${req.txId}' does not belong to client '${req.clientId}'.",
              ),
            ),
        )
      }
      return try {
        when (req.op) {
          SqliteRpcOp.Exec -> {
            val sql = req.sql.orEmpty()
            var totalChanges = 0
            var lastId = 0L
            for (stmt in splitSqlStatements(sql)) {
              val res = engine.execSingle(stmt, req.params)
              totalChanges += res.changes
              if (res.lastInsertRowId > 0L) lastId = res.lastInsertRowId
            }
            SqliteRpcResponse(id = req.id, ok = true, changes = totalChanges, lastInsertRowId = lastId)
          }
          SqliteRpcOp.ExecMany -> {
            val sql = req.sql.orEmpty()
            val insideTx = req.txId != null
            val sp = if (insideTx) null else engine.createSavepoint()
            try {
              val results = req.paramSets.map { p -> engine.execSingle(sql, p) }
              SqliteRpcResponse(id = req.id, ok = true, batchResults = results)
            } catch (t: Throwable) {
              if (sp != null) engine.restoreSavepoint(sp)
              throw t
            }
          }
          SqliteRpcOp.Query -> {
            val rows = engine.query(req.sql.orEmpty(), req.params)
            SqliteRpcResponse(id = req.id, ok = true, rows = rows)
          }
          SqliteRpcOp.Begin -> {
            if (activeTxId != null) {
              throw LocalDbError(LocalDbErrorCode.Invalid, "A transaction is already active on '$dbName'.")
            }
            val id = "tx-${++txCounter}"
            activeTxId = id
            activeTxOwnerClientId = req.clientId
            activeSavepoint = engine.createSavepoint()
            SqliteRpcResponse(id = req.id, ok = true, txId = id)
          }
          SqliteRpcOp.Commit -> {
            activeTxId = null
            activeTxOwnerClientId = null
            activeSavepoint = null
            SqliteRpcResponse(id = req.id, ok = true)
          }
          SqliteRpcOp.Rollback -> {
            activeSavepoint?.let { engine.restoreSavepoint(it) }
            activeTxId = null
            activeTxOwnerClientId = null
            activeSavepoint = null
            SqliteRpcResponse(id = req.id, ok = true)
          }
          SqliteRpcOp.Info -> {
            val role = if (req.clientId == ownerClientId) "owner" else "follower"
            SqliteRpcResponse(id = req.id, ok = true, info = currentInfo(role))
          }
          SqliteRpcOp.Destroy -> {
            destroyAll()
            SqliteRpcResponse(id = req.id, ok = true)
          }
        }
      } catch (t: Throwable) {
        SqliteRpcResponse(id = req.id, ok = false, error = toWire(toLocalDbError(t)))
      }
    }

    fun destroyAll() {
      if (destroyed) return
      destroyed = true
      // Broadcast destroyed BEFORE releasing the owner Web Lock so queued tabs mark closed instead of recreating.
      val broadcastWhileLockHeld = ownerLockHeld
      controlMessages += SqliteWasmControlMessage.Destroyed(dbName)
      for (h in handles.toList()) {
        h.markDestroyed()
      }
      handles.clear()
      lastDestroyOrdering[dbName] = broadcastWhileLockHeld
      ownerLockHeld = false
      idbBackups.remove(resourceNames.idbSqlite)
      activeCoordinators.remove(dbName)
    }
  }

  private inner class SqliteWasmHandle(
    override val name: String,
    val clientId: String,
    val role: String,
    private val coordinator: DbCoordinator,
  ) : ManagedLocalDatabase {
    private val listeners = mutableSetOf<(LocalDatabaseEvent) -> Unit>()
    private var closed = false
    private var currentTxId: String? = null

    private fun checkOpen() {
      if (closed || coordinator.destroyed) {
        throw LocalDbError(LocalDbErrorCode.Closed, "Database '$name' is closed.")
      }
    }

    fun markDestroyed() {
      if (closed) return
      closed = true
      listeners.toList().forEach { it(LocalDatabaseEvent.Destroyed) }
      listeners.clear()
    }

    private fun sendRpc(
      op: SqliteRpcOp,
      sql: String? = null,
      params: List<Any?> = emptyList(),
      paramSets: List<List<Any?>> = emptyList(),
      txId: String? = currentTxId,
    ): SqliteRpcResponse {
      checkOpen()
      val res =
        coordinator.handleRpc(
          SqliteRpcRequest(
            id = ++rpcCounter,
            clientId = clientId,
            op = op,
            sql = sql,
            params = params,
            paramSets = paramSets,
            txId = txId,
          ),
        )
      if (!res.ok) {
        throw fromWire(res.error ?: WireError(LocalDbErrorCode.Unknown.name, "RPC failed"))
      }
      return res
    }

    override fun exec(
      sql: String,
      vararg params: Any?,
    ): Int = execRun(sql, *params).changes

    override fun execRun(
      sql: String,
      vararg params: Any?,
    ): SqlRunResult {
      val res = sendRpc(SqliteRpcOp.Exec, sql = sql, params = params.toList())
      return SqlRunResult(changes = res.changes, lastInsertRowId = res.lastInsertRowId)
    }

    override fun execNamed(
      sql: String,
      params: Map<String, Any?>,
    ): SqlRunResult {
      val (rewritten, ordered) = rewriteNamedSqlParams(sql, params)
      val res = sendRpc(SqliteRpcOp.Exec, sql = rewritten, params = ordered)
      return SqlRunResult(changes = res.changes, lastInsertRowId = res.lastInsertRowId)
    }

    override fun execMany(
      sql: String,
      paramSets: List<List<Any?>>,
    ): List<SqlRunResult> = sendRpc(SqliteRpcOp.ExecMany, sql = sql, paramSets = paramSets).batchResults

    override fun query(
      sql: String,
      vararg params: Any?,
    ): List<Map<String, Any?>> = sendRpc(SqliteRpcOp.Query, sql = sql, params = params.toList()).rows

    override fun <T> transaction(action: LocalDatabase.() -> T): T {
      checkOpen()
      val beginRes = sendRpc(SqliteRpcOp.Begin, txId = null)
      val tx = beginRes.txId ?: throw LocalDbError(LocalDbErrorCode.Unknown, "Missing tx id")
      currentTxId = tx
      return try {
        val result = action()
        sendRpc(SqliteRpcOp.Commit, txId = tx)
        result
      } catch (t: Throwable) {
        runCatching { sendRpc(SqliteRpcOp.Rollback, txId = tx) }
        throw t
      } finally {
        currentTxId = null
      }
    }

    override fun info(): LocalDatabaseInfo = sendRpc(SqliteRpcOp.Info).info ?: coordinator.currentInfo(role)

    override fun subscribe(listener: (LocalDatabaseEvent) -> Unit): () -> Unit {
      listeners += listener
      return { listeners.remove(listener) }
    }

    override fun destroy() {
      if (closed) return
      coordinator.destroyAll()
    }

    override fun close() {
      if (closed) return
      closed = true
      coordinator.handles.remove(this)
      listeners.clear()
      if (coordinator.handles.isEmpty()) {
        coordinator.ownerLockHeld = false
        activeCoordinators.remove(name)
      }
    }
  }

  private fun selectBackend(): Pair<SqliteWasmBackend, Int> {
    var attempts = 0
    for (candidate in options.backends) {
      attempts++
      val blocked =
        when (candidate) {
          SqliteWasmBackend.Opfs -> options.simulation.opfsBlocked
          SqliteWasmBackend.IndexedDb -> options.simulation.indexedDbBlocked
          SqliteWasmBackend.Memory -> false
        }
      if (!blocked) {
        return candidate to attempts
      }
    }
    throw LocalDbError(LocalDbErrorCode.Unavailable, "No SQLite WASM storage backend is available.")
  }

  override suspend fun open(options: OpenLocalDatabaseOptions): ManagedLocalDatabase {
    val names = databaseNamesFor(namespace, options.name)
    val clientId = "tab-${++clientCounter}"
    val existing = activeCoordinators[options.name]
    if (existing != null && !existing.destroyed) {
      controlMessages += SqliteWasmControlMessage.Who(clientId)
      controlMessages += SqliteWasmControlMessage.Owner(existing.ownerClientId, existing.backend)
      controlMessages += SqliteWasmControlMessage.Join(clientId)
      val follower = SqliteWasmHandle(options.name, clientId, "follower", existing)
      existing.handles += follower
      applyMigrations(existing, options.migrations)
      return follower
    }
    val (backend, attempts) = selectBackend()
    val superseded = mutableListOf<String>()
    if (backend == SqliteWasmBackend.Opfs && names.idbSqlite in idbBackups) {
      if (this.options.supersede) {
        idbBackups.remove(names.idbSqlite)
      } else {
        superseded += SqliteWasmBackend.IndexedDb.wire
      }
    } else if (backend == SqliteWasmBackend.IndexedDb) {
      idbBackups += names.idbSqlite
    }
    val coordinator = DbCoordinator(options.name, names, backend, attempts, superseded, clientId)
    activeCoordinators[options.name] = coordinator
    val owner = SqliteWasmHandle(options.name, clientId, "owner", coordinator)
    coordinator.handles += owner
    applyMigrations(coordinator, options.migrations)
    return owner
  }

  private fun applyMigrations(
    coordinator: DbCoordinator,
    migrations: List<LocalDbMigration>,
  ) {
    if (migrations.isEmpty()) return
    val target =
      object : MigrationTarget {
        override fun getUserVersion(): Int = coordinator.engine.userVersion

        override fun setUserVersion(version: Int) {
          coordinator.engine.userVersion = version
        }

        override fun <T> inTransaction(block: () -> T): T {
          val sp = coordinator.engine.createSavepoint()
          return try {
            block()
          } catch (t: Throwable) {
            coordinator.engine.restoreSavepoint(sp)
            throw t
          }
        }

        override fun executeMigrationSql(sql: String) {
          for (stmt in splitSqlStatements(sql)) {
            coordinator.engine.execSingle(stmt, emptyList())
          }
        }
      }
    runMigrations(target, migrations)
  }

  /** Sends a raw RPC request to an active database coordinator (for verifying cross-tab tx isolation). */
  fun sendRawRpc(
    name: String,
    request: SqliteRpcRequest,
  ): SqliteRpcResponse {
    val coord =
      activeCoordinators[name]
        ?: return SqliteRpcResponse(
          id = request.id,
          ok = false,
          error = toWire(LocalDbError(LocalDbErrorCode.Closed, "Database '$name' is not open.")),
        )
    return coord.handleRpc(request)
  }

  override suspend fun destroy(name: String) {
    val names = databaseNamesFor(namespace, name)
    val coord = activeCoordinators[name]
    if (coord != null) {
      coord.destroyAll()
    } else {
      controlMessages += SqliteWasmControlMessage.Destroyed(name)
      idbBackups.remove(names.idbSqlite)
    }
  }

  override suspend fun estimate(): LocalStorageEstimate =
    LocalStorageEstimate(
      usageBytes = options.simulation.usageBytes,
      quotaBytes = options.simulation.quotaBytes,
    )

  override suspend fun requestPersistence(): Boolean = options.simulation.persistentGranted

  suspend fun probe(): SqliteStorageProbe {
    val probeName = "__probe_${Clock.System.now().toEpochMilliseconds()}"
    val db = open(OpenLocalDatabaseOptions(name = probeName))
    val dbInfo = db.info()
    val est = estimate()
    db.destroy()
    val resolvedBackend =
      SqliteWasmBackend.entries.firstOrNull { it.wire == dbInfo.backend } ?: SqliteWasmBackend.Memory
    return SqliteStorageProbe(
      backend = resolvedBackend,
      persistent = dbInfo.persistent,
      fts5 = dbInfo.fts5,
      features =
        SqliteStorageFeatures(
          opfs = !options.simulation.opfsBlocked,
          indexedDb = !options.simulation.indexedDbBlocked,
          memory = true,
          fts5 = options.simulation.fts5Supported,
        ),
      estimate = est,
    )
  }
}

fun createSqliteWasmProvider(options: SqliteWasmProviderOptions = SqliteWasmProviderOptions()): SqliteWasmDatabaseProvider =
  SqliteWasmDatabaseProvider(options)

fun createSqliteWasmMemoryProvider(namespace: String = "molecule"): SqliteWasmDatabaseProvider =
  SqliteWasmDatabaseProvider(
    SqliteWasmProviderOptions(
      namespace = namespace,
      backends = listOf(SqliteWasmBackend.Memory),
    ),
  )

fun createSqliteWasmTestProvider(
  simulation: SqliteWasmSimulation = SqliteWasmSimulation(),
  namespace: String = "molecule",
  supersede: Boolean = true,
): SqliteWasmDatabaseProvider =
  SqliteWasmDatabaseProvider(
    SqliteWasmProviderOptions(
      namespace = namespace,
      supersede = supersede,
      simulation = simulation,
    ),
  )

// ============================================================================
// 26. @molecule/app-maps-leaflet
// ============================================================================

data class LeafletTileStyle(
  val id: String,
  val name: String,
  val url: String,
  val attribution: String = "&copy; OpenStreetMap contributors",
  val maxZoom: Int = 19,
)

data class LeafletDivIconSpec(
  val className: String = "",
  val html: String,
  val iconSize: Pair<Int, Int> = 26 to 38,
  val iconAnchor: Pair<Int, Int> = 13 to 38,
  val popupAnchor: Pair<Int, Int> = 0 to -34,
)

fun leafletDefaultPinSvg(color: String = "#2563eb"): String {
  val safeColor = escapeAttributeValue(color)
  return """<svg width="26" height="38" viewBox="0 0 26 38" xmlns="http://www.w3.org/2000/svg">""" +
    """<path d="M13 0C5.8 0 0 5.8 0 13c0 9.2 13 25 13 25s13-15.8 13-25C26 5.8 20.2 0 13 0z" fill="$safeColor"/>""" +
    """<circle cx="13" cy="13" r="5" fill="#fff"/></svg>"""
}

fun createLeafletDefaultIcon(color: String = "#2563eb"): LeafletDivIconSpec =
  LeafletDivIconSpec(
    className = "",
    html = leafletDefaultPinSvg(color),
    iconSize = 26 to 38,
    iconAnchor = 13 to 38,
    popupAnchor = 0 to -34,
  )

class LeafletMapProvider : MapProvider {
  private val providerName: String = "leaflet"
  val requiresApiKey: Boolean = false

  fun getName(): String = providerName

  fun getStyles(): List<LeafletTileStyle> =
    listOf(
      LeafletTileStyle(
        id = "osm",
        name = "OpenStreetMap",
        url = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        attribution = "&copy; OpenStreetMap contributors",
        maxZoom = 19,
      ),
    )

  override fun createMap(viewport: Viewport): MapController = MapController(viewport)

  fun getSnapshot(controller: MapController): Nothing =
    throw UnsupportedOperationException(
      "Leaflet (${controller.viewport.center.latitude},${controller.viewport.center.longitude}) does not support getSnapshot().",
    )
}

val leafletMapProvider: LeafletMapProvider = LeafletMapProvider()

// ============================================================================
// 27. @molecule/app-markdown-marked
// ============================================================================

data class MarkedConfig(
  val sanitize: Boolean = true,
  val gfm: Boolean = true,
  val breaks: Boolean = false,
  val linkTarget: String? = null,
  val headingIds: Boolean = true,
  val slugify: ((String) -> String)? = null,
  val footnoteLabel: String = "Footnotes",
  val footnoteBackrefLabel: String = "Back to content",
)

data class MarkedRenderOptions(
  val sanitize: Boolean? = null,
  val gfm: Boolean? = null,
  val breaks: Boolean? = null,
  val elementAttributes: Map<String, Map<String, String>> = emptyMap(),
  val linkTarget: String? = null,
  val headingIds: Boolean? = null,
  val components: Map<String, Any>? = null,
)

fun escapeMarkedHtml(input: String): String = escapeAttributeValue(input)

private fun decodeBasicEntities(text: String): String =
  text
    .replace("&quot;", "\"")
    .replace("&#39;", "'")
    .replace("&lt;", "<")
    .replace("&gt;", ">")
    .replace("&amp;", "&")

private fun headingPlainLabel(raw: String): String {
  val withImgAlt = Regex("""!\[([^]]*)]\([^)]+\)""").replace(raw) { it.groupValues[1] }
  val withLinkText = Regex("""\[([^]]+)]\([^)]+\)""").replace(withImgAlt) { it.groupValues[1] }
  val noInlineSyntax =
    withLinkText
      .replace(Regex("""\*\*([^*]+)\*\*"""), "$1")
      .replace(Regex("""\*([^*]+)\*"""), "$1")
      .replace(Regex("""`([^`]+)`"""), "$1")
      .replace(Regex("""~~([^~]+)~~"""), "$1")
      .replace(Regex("""<img\b[^>]*\balt=["']([^"']*)["'][^>]*>""", RegexOption.IGNORE_CASE), "$1")
      .replace(Regex("""<[^>]+>"""), "")
  return decodeBasicEntities(noInlineSyntax).trim()
}

private data class FootnoteExtraction(
  val bodyMarkdown: String,
  val definitions: LinkedHashMap<String, String>,
)

private fun extractFootnotes(markdown: String): FootnoteExtraction {
  val defs = linkedMapOf<String, String>()
  val kept = mutableListOf<String>()
  val defRegex = Regex("""^\[\^([A-Za-z0-9_-]+)]:\s*(.+)$""")
  var fenced = false
  for (line in markdown.lines()) {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced
      kept += line
      continue
    }
    if (!fenced) {
      val m = defRegex.matchEntire(line)
      if (m != null) {
        defs[m.groupValues[1]] = m.groupValues[2].trim()
        continue
      }
    }
    kept += line
  }
  return FootnoteExtraction(kept.joinToString("\n"), defs)
}

private fun buildTagAttrs(
  tag: String,
  elementAttributes: Map<String, Map<String, String>>,
  baseAttrs: Map<String, String> = emptyMap(),
): String {
  val merged = linkedMapOf<String, String>()
  merged.putAll(baseAttrs)
  val configured = elementAttributes[tag]
  if (configured != null) {
    for ((k, v) in configured) {
      if (k == "class" && "class" in merged) {
        merged["class"] = listOf(merged["class"].orEmpty(), v).filter { it.isNotBlank() }.joinToString(" ")
      } else {
        merged[k] = v
      }
    }
  }
  return buildString {
    for ((k, v) in merged) {
      append(" $k=\"${escapeAttributeValue(v)}\"")
    }
  }
}

class MarkedMarkdownProvider(
  val config: MarkedConfig = MarkedConfig(),
) : MarkdownProvider {
  override val name: String = "marked"

  override fun render(
    markdown: String,
    options: MarkdownOptions,
  ): RenderedMarkdown =
    renderMarked(
      markdown = markdown,
      options =
        MarkedRenderOptions(
          sanitize = options.sanitize,
          gfm = options.gfm,
          breaks = options.breaks,
          elementAttributes = options.elementAttributes,
          linkTarget = options.linkTarget ?: if (options.newWindow) "_blank" else null,
          headingIds = config.headingIds,
        ),
    )

  fun renderMarked(
    markdown: String,
    options: MarkedRenderOptions = MarkedRenderOptions(),
  ): RenderedMarkdown {
    if (!options.components.isNullOrEmpty()) {
      throw I18nError(
        "markdown.components.unsupported",
        "Custom markdown components are not supported by marked.",
      )
    }
    checkElementAttributes(options.elementAttributes)
    val sanitize = options.sanitize ?: config.sanitize
    val gfm = options.gfm ?: config.gfm
    val breaks = options.breaks ?: config.breaks
    val linkTarget = options.linkTarget ?: config.linkTarget
    val headingIds = options.headingIds ?: config.headingIds

    val extracted = extractFootnotes(markdown)
    val referencedFootnotes = linkedSetOf<String>()
    val slugger = HeadingSlugger(config.slugify)
    val toc = mutableListOf<TocEntry>()
    val blocks = mutableListOf<MarkdownBlock>()

    val headingRegex = Regex("""^(#{1,6})\s+(.+)$""")
    val olRegex = Regex("""^\d+\.\s+(.+)$""")
    val hrRegex = Regex("""^\s*(?:---+|___+|\*\*\*+)\s*$""")
    val tableSepRegex = Regex("""^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$""")

    val lines = extracted.bodyMarkdown.lines()
    var fenced = false
    var codeLang: String? = null
    val codeBuf = mutableListOf<String>()
    var idx = 0

    while (idx < lines.size) {
      val line = lines[idx]
      if (line.startsWith("```")) {
        if (fenced) {
          blocks += MarkdownBlock("pre", codeBuf.joinToString("\n"), codeLang)
          codeBuf.clear()
          codeLang = null
        } else {
          codeLang = line.removePrefix("```").trim().takeIf { it.isNotEmpty() }
        }
        fenced = !fenced
        idx++
        continue
      }
      if (fenced) {
        codeBuf += line
        idx++
        continue
      }
      if (gfm && line.contains('|') && idx + 1 < lines.size && tableSepRegex.matches(lines[idx + 1])) {
        val tableLines = mutableListOf(line)
        idx += 2
        while (idx < lines.size && lines[idx].isNotBlank() && lines[idx].contains('|')) {
          tableLines += lines[idx]
          idx++
        }
        blocks += MarkdownBlock("table", tableLines.joinToString("\n"))
        continue
      }
      val hm = headingRegex.matchEntire(line)
      val olm = olRegex.matchEntire(line)
      when {
        hm != null -> {
          val level = hm.groupValues[1].length
          val body = hm.groupValues[2]
          val label = headingPlainLabel(body)
          val id = if (headingIds) slugger.slug(label) else null
          if (id != null) {
            toc += TocEntry(id = id, text = label, level = level)
          }
          blocks += MarkdownBlock("h$level", body, id)
        }
        hrRegex.matches(line) -> blocks += MarkdownBlock("hr", "")
        olm != null -> blocks += MarkdownBlock("oli", olm.groupValues[1])
        line.startsWith("- ") || line.startsWith("* ") -> blocks += MarkdownBlock("li", line.drop(2))
        line.startsWith("> ") -> blocks += MarkdownBlock("blockquote", line.drop(2))
        line.isBlank() -> blocks += MarkdownBlock("", "")
        else -> {
          val last = blocks.lastOrNull()
          if (last?.tag == "p") {
            blocks[blocks.lastIndex] = last.copy(text = last.text + "\n" + line)
          } else {
            blocks += MarkdownBlock("p", line)
          }
        }
      }
      idx++
    }
    if (fenced) {
      blocks += MarkdownBlock("pre", codeBuf.joinToString("\n"), codeLang)
    }

    val fnRefRegex = Regex("""\[\^([A-Za-z0-9_-]+)]""")
    val imageRegex = Regex("""!\[([^]]*)]\(([^)]+)\)""")
    val inlineTokenRegex =
      Regex("""\*\*([^*]+)\*\*|`([^`]+)`|\*([^*]+)\*|~~([^~]+)~~|\[([^\]]+)]\(([^)]+)\)""")

    fun renderInline(text: String): String {
      val withImages =
        imageRegex.replace(text) { m ->
          val alt = m.groupValues[1]
          val src = m.groupValues[2].trim()
          if (isRefusedMarkdownUrl(src, sanitize)) {
            escapeMarkedHtml(alt)
          } else {
            val attrs = buildTagAttrs("img", options.elementAttributes, linkedMapOf("src" to src, "alt" to alt))
            "\u0001RAW:<img$attrs/>\u0002"
          }
        }
      val withFootnotes =
        fnRefRegex.replace(withImages) { m ->
          val fnId = m.groupValues[1]
          if (fnId in extracted.definitions) {
            referencedFootnotes += fnId
            val num = referencedFootnotes.indexOf(fnId) + 1
            "\u0001RAW:<sup id=\"fnref-${escapeAttributeValue(fnId)}\">" +
              "<a href=\"#fn-${escapeAttributeValue(fnId)}\" data-footnote-ref>$num</a></sup>\u0002"
          } else {
            m.value
          }
        }
      val sb = StringBuilder()
      var cursor = 0
      val rawSegmentRegex = Regex("\u0001RAW:([^\u0002]*)\u0002")

      fun appendPlain(segment: String) {
        var pos = 0
        for (rm in rawSegmentRegex.findAll(segment)) {
          if (pos < rm.range.first) {
            val chunk = segment.substring(pos, rm.range.first)
            val escaped = if (sanitize) escapeMarkedHtml(chunk) else chunk
            sb.append(if (breaks) escaped.replace("\n", "<br>") else escaped)
          }
          sb.append(rm.groupValues[1])
          pos = rm.range.last + 1
        }
        if (pos < segment.length) {
          val chunk = segment.substring(pos)
          val escaped = if (sanitize) escapeMarkedHtml(chunk) else chunk
          sb.append(if (breaks) escaped.replace("\n", "<br>") else escaped)
        }
      }

      for (m in inlineTokenRegex.findAll(withFootnotes)) {
        if (cursor < m.range.first) {
          appendPlain(withFootnotes.substring(cursor, m.range.first))
        }
        when {
          m.groups[1] != null -> {
            val attrs = buildTagAttrs("strong", options.elementAttributes)
            sb.append("<strong$attrs>${escapeMarkedHtml(m.groupValues[1])}</strong>")
          }
          m.groups[2] != null -> {
            val attrs = buildTagAttrs("code", options.elementAttributes)
            sb.append("<code$attrs>${escapeMarkedHtml(m.groupValues[2])}</code>")
          }
          m.groups[3] != null -> {
            val attrs = buildTagAttrs("em", options.elementAttributes)
            sb.append("<em$attrs>${escapeMarkedHtml(m.groupValues[3])}</em>")
          }
          m.groups[4] != null -> {
            if (gfm) {
              val attrs = buildTagAttrs("del", options.elementAttributes)
              sb.append("<del$attrs>${escapeMarkedHtml(m.groupValues[4])}</del>")
            } else {
              appendPlain(m.value)
            }
          }
          m.groups[5] != null && m.groups[6] != null -> {
            val label = m.groupValues[5]
            val href = m.groupValues[6].trim()
            if (isRefusedMarkdownUrl(href, sanitize)) {
              sb.append(escapeMarkedHtml(label))
            } else {
              val base = linkedMapOf("href" to href)
              if (linkTarget == "_blank") {
                base["target"] = "_blank"
                base["rel"] = "noopener noreferrer"
              } else if (!linkTarget.isNullOrBlank()) {
                base["target"] = linkTarget
              }
              val attrs = buildTagAttrs("a", options.elementAttributes, base)
              sb.append("<a$attrs>${escapeMarkedHtml(label)}</a>")
            }
          }
        }
        cursor = m.range.last + 1
      }
      if (cursor < withFootnotes.length) {
        appendPlain(withFootnotes.substring(cursor))
      }
      return sb.toString()
    }

    val html =
      buildString {
        var listKind: String? = null

        fun closeList(next: String?) {
          if (listKind != null && listKind != next) {
            append("</$listKind>")
            listKind = null
          }
        }

        for (block in blocks) {
          when (block.tag) {
            "" -> closeList(null)
            "li", "oli" -> {
              val needed = if (block.tag == "oli") "ol" else "ul"
              closeList(needed)
              if (listKind == null) {
                append("<$needed${buildTagAttrs(needed, options.elementAttributes)}>")
                listKind = needed
              }
              var body = block.text
              var checkbox = ""
              if (gfm && block.tag == "li") {
                if (body.startsWith("[x] ") || body.startsWith("[X] ")) {
                  checkbox =
                    "<input type=\"checkbox\" checked disabled${buildTagAttrs("input", options.elementAttributes)}/> "
                  body = body.drop(4)
                } else if (body.startsWith("[ ] ")) {
                  checkbox =
                    "<input type=\"checkbox\" disabled${buildTagAttrs("input", options.elementAttributes)}/> "
                  body = body.drop(4)
                }
              }
              append("<li${buildTagAttrs("li", options.elementAttributes)}>$checkbox${renderInline(body)}</li>")
            }
            "hr" -> {
              closeList(null)
              append("<hr${buildTagAttrs("hr", options.elementAttributes)}/>")
            }
            "table" -> {
              closeList(null)
              val rows =
                block.text.lines().map { row ->
                  row
                    .trim()
                    .trim('|')
                    .split('|')
                    .map { it.trim() }
                }
              if (rows.isNotEmpty()) {
                append("<table${buildTagAttrs("table", options.elementAttributes)}>")
                append("<thead${buildTagAttrs("thead", options.elementAttributes)}>")
                append("<tr${buildTagAttrs("tr", options.elementAttributes)}>")
                for (h in rows.first()) {
                  append("<th${buildTagAttrs("th", options.elementAttributes)}>${renderInline(h)}</th>")
                }
                append("</tr></thead>")
                append("<tbody${buildTagAttrs("tbody", options.elementAttributes)}>")
                for (r in rows.drop(1)) {
                  append("<tr${buildTagAttrs("tr", options.elementAttributes)}>")
                  for (c in r) {
                    append("<td${buildTagAttrs("td", options.elementAttributes)}>${renderInline(c)}</td>")
                  }
                  append("</tr>")
                }
                append("</tbody></table>")
              }
            }
            "pre" -> {
              closeList(null)
              append("<pre${buildTagAttrs("pre", options.elementAttributes)}>")
              val baseCode = linkedMapOf<String, String>()
              if (!block.id.isNullOrBlank()) {
                baseCode["class"] = "language-${block.id}"
              }
              val codeAttrs = buildTagAttrs("code", options.elementAttributes, baseCode)
              append("<code$codeAttrs>${escapeMarkedHtml(block.text)}</code></pre>")
            }
            else -> {
              closeList(null)
              val base = linkedMapOf<String, String>()
              if (block.id != null) base["id"] = block.id
              val attrs = buildTagAttrs(block.tag, options.elementAttributes, base)
              append("<${block.tag}$attrs>${renderInline(block.text)}</${block.tag}>")
            }
          }
        }
        closeList(null)

        if (referencedFootnotes.isNotEmpty()) {
          val fnSectionAttrs = buildTagAttrs("footnotes", options.elementAttributes)
          append("<section data-footnotes$fnSectionAttrs>")
          append("<h2 id=\"footnote-label\">${escapeMarkedHtml(config.footnoteLabel)}</h2><ol>")
          for (fnId in referencedFootnotes) {
            val content = extracted.definitions[fnId].orEmpty()
            val safeId = escapeAttributeValue(fnId)
            append("<li id=\"fn-$safeId\"><p>${renderInline(content)} ")
            append(
              "<a href=\"#fnref-$safeId\" data-footnote-backref " +
                "aria-label=\"${escapeAttributeValue(config.footnoteBackrefLabel)}\">↩</a></p></li>",
            )
          }
          append("</ol></section>")
        }
      }

    return RenderedMarkdown(html = html, toc = toc, blocks = blocks)
  }
}

fun createMarkedProvider(config: MarkedConfig = MarkedConfig()): MarkedMarkdownProvider = MarkedMarkdownProvider(config)

// ============================================================================
// 28. @molecule/app-markdown-react-markdown
// ============================================================================

typealias MarkdownCustomComponent = (innerHtml: String, attributes: Map<String, String>) -> String

data class ReactMarkdownConfig(
  val sanitize: Boolean = true,
  val gfm: Boolean = true,
  val breaks: Boolean = false,
  val linkTarget: String? = null,
  val headingIds: Boolean = true,
  val allowedElements: Set<String>? = null,
  val disallowedElements: Set<String> = emptySet(),
  val components: Map<String, MarkdownCustomComponent> = emptyMap(),
)

private val PRELOAD_LINK_REGEX =
  Regex("""<link\b[^>]*\brel=["']preload["'][^>]*/?>""", RegexOption.IGNORE_CASE)

class ReactMarkdownProvider(
  val config: ReactMarkdownConfig = ReactMarkdownConfig(),
) : MarkdownProvider {
  override val name: String = "react-markdown"

  private fun validateComponents(components: Map<String, MarkdownCustomComponent>) {
    for (tag in components.keys) {
      if (tag !in MARKDOWN_ELEMENTS) {
        throw I18nError(
          "markdown.components.invalid",
          "Invalid custom markdown component '$tag'.",
          mapOf("component" to tag),
        )
      }
    }
  }

  private fun isElementAllowed(tag: String): Boolean {
    val allowed = config.allowedElements
    if (allowed != null) {
      return tag in allowed
    }
    return tag !in config.disallowedElements
  }

  override fun render(
    markdown: String,
    options: MarkdownOptions,
  ): RenderedMarkdown = renderWithComponents(markdown, options, config.components)

  fun renderWithComponents(
    markdown: String,
    options: MarkdownOptions = MarkdownOptions(),
    components: Map<String, MarkdownCustomComponent> = config.components,
  ): RenderedMarkdown {
    validateComponents(components)
    checkElementAttributes(options.elementAttributes)

    val effectiveSanitize = options.sanitize && config.sanitize
    val marked =
      MarkedMarkdownProvider(
        MarkedConfig(
          sanitize = effectiveSanitize,
          gfm = options.gfm && config.gfm,
          breaks = options.breaks || config.breaks,
          linkTarget = options.linkTarget ?: config.linkTarget,
          headingIds = config.headingIds,
        ),
      )
    val baseResult =
      marked.renderMarked(
        markdown,
        MarkedRenderOptions(
          sanitize = effectiveSanitize,
          gfm = options.gfm && config.gfm,
          breaks = options.breaks || config.breaks,
          elementAttributes = options.elementAttributes,
          linkTarget = options.linkTarget ?: if (options.newWindow) "_blank" else config.linkTarget,
          headingIds = config.headingIds,
        ),
      )

    var processedHtml = PRELOAD_LINK_REGEX.replace(baseResult.html, "")

    // Apply allowedElements (takes precedence over disallowedElements) and custom component overrides.
    val candidateTags =
      (MARKDOWN_ELEMENTS + components.keys + config.disallowedElements + config.allowedElements.orEmpty()).distinct()
    for (tag in candidateTags) {
      if (tag == "footnotes") continue
      val allowed = isElementAllowed(tag)
      val custom = components[tag]
      if (!allowed || custom != null) {
        val pairedRegex = Regex("""<$tag(\s[^>]*)?>(.*?)</$tag>""", setOf(RegexOption.DOT_MATCHES_ALL))
        processedHtml =
          pairedRegex.replace(processedHtml) { m ->
            val rawAttrs = m.groupValues[1]
            val inner = m.groupValues[2]
            if (!allowed) {
              inner
            } else {
              custom?.invoke(inner, parseSimpleAttributes(rawAttrs)) ?: m.value
            }
          }
        val selfClosingRegex = Regex("""<$tag(\s[^>]*)?/>""")
        processedHtml =
          selfClosingRegex.replace(processedHtml) { m ->
            val rawAttrs = m.groupValues[1]
            if (!allowed) {
              ""
            } else {
              custom?.invoke("", parseSimpleAttributes(rawAttrs)) ?: m.value
            }
          }
      }
    }

    val filteredToc =
      baseResult.toc.filter { entry -> isElementAllowed("h${entry.level}") }

    return RenderedMarkdown(
      html = processedHtml,
      toc = filteredToc,
      blocks = baseResult.blocks,
    )
  }

  private fun parseSimpleAttributes(rawAttrs: String): Map<String, String> {
    if (rawAttrs.isBlank()) return emptyMap()
    val out = linkedMapOf<String, String>()
    val attrRegex = Regex("""([A-Za-z0-9_:-]+)(?:="([^"]*)")?""")
    for (m in attrRegex.findAll(rawAttrs)) {
      out[m.groupValues[1]] = m.groupValues[2]
    }
    return out
  }
}

fun createReactMarkdownProvider(config: ReactMarkdownConfig = ReactMarkdownConfig()): ReactMarkdownProvider = ReactMarkdownProvider(config)

// ============================================================================
// 29. @molecule/app-query-tanstack
// ============================================================================

data class TanStackQueryConfig(
  val staleMs: Long = 300_000L,
  val gcMs: Long = 1_800_000L,
  val staleTime: Long? = null,
  val gcTime: Long? = null,
  val retry: Boolean = false,
) {
  val effectiveStaleMs: Long get() = if (staleMs != 300_000L || staleTime == null) staleMs else staleTime
  val effectiveGcMs: Long get() = if (gcMs != 1_800_000L || gcTime == null) gcMs else gcTime
}

class TanStackQueryClient(
  private val scope: CoroutineScope,
  private val config: QueryConfig = QueryConfig(),
  private val now: () -> Long = tanStackMonotonicClock(),
) : QueryClient {
  private class ActiveFetch<T>(
    val generation: Long,
  ) {
    val deferred = CompletableDeferred<T>()
    lateinit var job: Job
    var demands: Int = 0
  }

  private class CacheEntry<T>(
    val key: QueryKey<T>,
    var gcMs: Long,
  ) {
    var state: QueryState<T> = QueryState()
    var stale: Boolean = true
    var active: ActiveFetch<T>? = null
    var generation: Long = 0L
    var gcJob: Job? = null
    val listeners = mutableSetOf<(QueryState<T>) -> Unit>()

    fun emit(next: QueryState<T>) {
      state = next
      listeners.toList().forEach { it(next) }
    }
  }

  private val entries = linkedMapOf<String, CacheEntry<*>>()
  private val normalizers = mutableMapOf<String, (Any?) -> Any?>()
  private var cancelledFetchesCount = 0

  val cancelledFetches: Int get() = cancelledFetchesCount

  @Suppress("UNCHECKED_CAST")
  private fun <T> lookup(key: QueryKey<T>): CacheEntry<T>? = entries[key.hash] as? CacheEntry<T>

  private fun <T> ensureEntry(
    key: QueryKey<T>,
    gcMs: Long? = null,
  ): CacheEntry<T> {
    val existing = lookup(key)
    if (existing != null) {
      if (gcMs != null) existing.gcMs = gcMs
      return existing
    }
    return CacheEntry(key, gcMs ?: config.effectiveGcMs).also { entries[key.hash] = it }
  }

  @Suppress("UNCHECKED_CAST")
  private fun <T> applyNormalizer(
    key: QueryKey<T>,
    value: T,
  ): T {
    val fn = normalizers[key.hash] ?: return value
    return fn(value) as T
  }

  private fun <T> registerNormalizer(options: QueryOptions<T>): CacheEntry<T> {
    val entry = ensureEntry(options.key, options.effectiveGcMs)
    val norm = options.normalize
    if (norm != null) {
      @Suppress("UNCHECKED_CAST")
      normalizers[options.key.hash] = { raw -> norm(raw as T) }
      val currentData = entry.state.data
      if (currentData != null) {
        val normalized = norm(currentData)
        if (normalized != currentData) {
          entry.emit(entry.state.copy(data = normalized))
        }
      }
    }
    return entry
  }

  private fun isFresh(
    entry: CacheEntry<*>,
    options: QueryOptions<*>,
  ): Boolean {
    val updated = entry.state.updatedAt ?: return false
    val staleWindow = options.effectiveStaleMs ?: config.effectiveStaleMs
    return !entry.stale && (now() - updated) < staleWindow
  }

  private fun scheduleGc(entry: CacheEntry<*>) {
    entry.gcJob?.cancel()
    if (entry.listeners.isNotEmpty() || entries[entry.key.hash] !== entry) return
    entry.gcJob =
      scope.launch {
        delay(entry.gcMs)
        if (entry.listeners.isEmpty() && entry.active == null && entries[entry.key.hash] === entry) {
          entries.remove(entry.key.hash)
        }
      }
  }

  private fun <T> startFetch(
    entry: CacheEntry<T>,
    options: QueryOptions<T>,
    demand: Boolean,
  ): ActiveFetch<T> {
    entry.active?.let { existing ->
      if (demand) existing.demands++
      return existing
    }
    val gen = ++entry.generation
    val fetch = ActiveFetch<T>(gen)
    if (demand) fetch.demands++
    entry.active = fetch
    fetch.job =
      scope.launch(start = CoroutineStart.LAZY) {
        try {
          val raw = options.load()
          val data = applyNormalizer(options.key, raw)
          if (entry.active === fetch && entry.generation == gen) {
            entry.active = null
            entry.stale = false
            entry.emit(QueryState(data = data, status = QueryStatus.Success, error = null, fetching = false, updatedAt = now()))
            scheduleGc(entry)
          }
          fetch.deferred.complete(data)
        } catch (c: CancellationException) {
          // Race guard: never overwrite state with CancelledError when superseded by set() or clear().
          fetch.deferred.completeExceptionally(c)
          throw c
        } catch (t: Throwable) {
          if (entry.active === fetch && entry.generation == gen) {
            entry.active = null
            val wrapped = if (t is Exception) t else RuntimeException(t.message ?: t.toString(), t)
            entry.emit(
              entry.state.copy(
                status = QueryStatus.Error,
                error = wrapped,
                fetching = false,
              ),
            )
            scheduleGc(entry)
          }
          fetch.deferred.completeExceptionally(t)
        }
      }
    val nextStatus = if (entry.state.updatedAt == null) QueryStatus.Loading else entry.state.status
    entry.emit(entry.state.copy(status = nextStatus, fetching = true))
    fetch.job.start()
    return fetch
  }

  override fun <T> state(key: QueryKey<T>): QueryState<T> {
    val st = lookup(key)?.state ?: QueryState()
    return if (st.status == QueryStatus.Loading && !st.fetching && st.updatedAt == null) {
      st.copy(status = QueryStatus.Idle)
    } else {
      st
    }
  }

  override suspend fun <T> fetch(options: QueryOptions<T>): T {
    val entry = registerNormalizer(options)
    @Suppress("UNCHECKED_CAST")
    if (isFresh(entry, options)) return entry.state.data as T
    val active = startFetch(entry, options, demand = true)
    return try {
      active.deferred.await()
    } finally {
      active.demands--
    }
  }

  override fun <T> prefetch(options: QueryOptions<T>) {
    val entry = registerNormalizer(options)
    if (!isFresh(entry, options)) {
      startFetch(entry, options, demand = false)
    }
  }

  override fun <T> set(
    key: QueryKey<T>,
    value: T,
  ) {
    val entry = ensureEntry(key)
    val normalized = applyNormalizer(key, value)
    // Cancel any in-flight query BEFORE updating cached data so an aborted fetch cannot overwrite.
    val inFlight = entry.active
    entry.generation++
    entry.active = null
    if (inFlight != null) {
      cancelledFetchesCount++
      inFlight.job.cancel()
    }
    entry.stale = false
    entry.emit(
      QueryState(
        data = normalized,
        status = QueryStatus.Success,
        error = null,
        fetching = false,
        updatedAt = now(),
      ),
    )
    scheduleGc(entry)
  }

  /** Prefix invalidation without immediate refetch (`refetchType: 'none'`). */
  override fun invalidate(prefix: QueryKey<*>) {
    for (entry in entries.values) {
      if (entry.key.startsWith(prefix)) {
        entry.stale = true
      }
    }
  }

  override fun <T> subscribe(
    options: QueryOptions<T>,
    listener: (QueryState<T>) -> Unit,
  ): () -> Unit {
    val entry = registerNormalizer(options)
    entry.gcJob?.cancel()
    entry.listeners += listener
    listener(entry.state)
    if (options.enabled && !isFresh(entry, options)) {
      startFetch(entry, options, demand = false)
    }
    return {
      if (entry.listeners.remove(listener) && entry.listeners.isEmpty()) {
        val active = entry.active
        if (active != null && active.demands == 0) {
          entry.generation++
          entry.active = null
          entry.state =
            if (entry.state.updatedAt == null) QueryState() else entry.state.copy(fetching = false)
          active.job.cancel()
        }
        scheduleGc(entry)
      }
    }
  }

  override fun clear() {
    val all = entries.values.toList()
    entries.clear()
    normalizers.clear()
    for (entry in all) {
      entry.generation++
      entry.gcJob?.cancel()
      entry.active?.job?.cancel()
      entry.active = null
    }
  }
}

private fun tanStackMonotonicClock(): () -> Long {
  val mark = TimeSource.Monotonic.markNow()
  return { mark.elapsedNow().inWholeMilliseconds }
}

class TanStackQueryProvider(
  val tanStackConfig: TanStackQueryConfig = TanStackQueryConfig(),
) : QueryProvider {
  override val name: String = "tanstack"

  override fun createClient(
    scope: CoroutineScope,
    config: QueryConfig,
  ): QueryClient {
    val effectiveStale =
      if (config.staleMs != 300_000L || config.staleTime != null) {
        config.effectiveStaleMs
      } else {
        tanStackConfig.effectiveStaleMs
      }
    val effectiveGc =
      if (config.gcMs != 1_800_000L || config.gcTime != null) {
        config.effectiveGcMs
      } else {
        tanStackConfig.effectiveGcMs
      }
    return TanStackQueryClient(
      scope = scope,
      config = QueryConfig(staleMs = effectiveStale, gcMs = effectiveGc),
    )
  }
}

// ============================================================================
// 30. @molecule/app-realtime-socketio
// ============================================================================

enum class SocketioTransport(
  val wire: String,
) {
  WebSocket("websocket"),
  Polling("polling"),
}

data class SocketioConfig(
  val transports: List<SocketioTransport> = listOf(SocketioTransport.WebSocket, SocketioTransport.Polling),
  val path: String = "/socket.io",
  val bufferEvents: Boolean = true,
  val maxBufferSize: Int = 100,
)

data class SocketioBufferedEvent(
  val roomId: String?,
  val event: String,
  val data: JsonElement?,
)

enum class EngineIoPacketType(
  val code: Char,
) {
  Open('0'),
  Close('1'),
  Ping('2'),
  Pong('3'),
  Message('4'),
  Upgrade('5'),
  Noop('6'),
}

data class EngineIoPacket(
  val type: EngineIoPacketType,
  val data: String = "",
)

enum class SocketIoPacketType(
  val code: Char,
) {
  Connect('0'),
  Disconnect('1'),
  Event('2'),
  Ack('3'),
  ConnectError('4'),
  BinaryEvent('5'),
  BinaryAck('6'),
}

data class SocketIoPacket(
  val type: SocketIoPacketType,
  val namespace: String = "/",
  val id: Int? = null,
  val data: JsonElement? = null,
)

fun encodeEngineIoPacket(packet: EngineIoPacket): String = "${packet.type.code}${packet.data}"

fun decodeEngineIoPacket(raw: String): EngineIoPacket {
  require(raw.isNotEmpty()) { "Empty Engine.IO packet" }
  val type =
    EngineIoPacketType.entries.firstOrNull { it.code == raw[0] }
      ?: throw IllegalArgumentException("Unknown Engine.IO packet type '${raw[0]}'")
  return EngineIoPacket(type = type, data = raw.substring(1))
}

fun encodeSocketIoPacket(packet: SocketIoPacket): String =
  buildString {
    append(EngineIoPacketType.Message.code)
    append(packet.type.code)
    if (packet.namespace != "/") {
      append(packet.namespace)
      append(',')
    }
    if (packet.id != null) {
      append(packet.id)
    }
    if (packet.data != null) {
      append(packet.data.toString())
    }
  }

fun decodeSocketIoPacket(raw: String): SocketIoPacket {
  require(raw.isNotEmpty()) { "Empty Socket.IO packet" }
  val body =
    if (raw[0] == EngineIoPacketType.Message.code && raw.length >= 2) {
      raw.substring(1)
    } else {
      raw
    }
  val type =
    SocketIoPacketType.entries.firstOrNull { it.code == body[0] }
      ?: throw IllegalArgumentException("Unknown Socket.IO packet type '${body[0]}'")
  var idx = 1
  var namespace = "/"
  if (idx < body.length && body[idx] == '/') {
    val comma = body.indexOf(',', idx)
    if (comma < 0) {
      namespace = body.substring(idx)
      idx = body.length
    } else {
      namespace = body.substring(idx, comma)
      idx = comma + 1
    }
  }
  val idStart = idx
  while (idx < body.length && body[idx].isDigit()) idx++
  val id = if (idx > idStart) body.substring(idStart, idx).toInt() else null
  val data =
    if (idx < body.length) {
      Json.parseToJsonElement(body.substring(idx))
    } else {
      null
    }
  return SocketIoPacket(type = type, namespace = namespace, id = id, data = data)
}

interface SocketioWireDriver {
  fun emitFrame(
    event: String,
    payload: JsonElement?,
    encodedPacket: String,
  )

  fun onDisconnect() {}
}

class SocketioRealtimeConnection(
  val url: String,
  val options: RealtimeConnectionOptions = RealtimeConnectionOptions(),
  val config: SocketioConfig = SocketioConfig(),
  private val wireDriver: SocketioWireDriver? = null,
) : RealtimeConnection {
  companion object {
    const val EVENT_JOIN = "molecule:join"
    const val EVENT_LEAVE = "molecule:leave"
    const val EVENT_ROOM_SEND = "molecule:room-send"
    const val EVENT_JOINED = "molecule:joined"
    const val EVENT_LEFT = "molecule:left"
    const val EVENT_JOIN_DENIED = "molecule:join-denied"
    const val EVENT_PRESENCE = "molecule:presence"
    const val RESERVED_PREFIX = "molecule:"
  }

  private var state: RealtimeConnectionState = RealtimeConnectionState.Connecting
  private var hasConnectedOnce: Boolean = false
  private var manuallyDisconnected: Boolean = false
  private var recoveredFlag: Boolean = false

  private val desired = linkedSetOf<String>()
  private val confirmed = linkedSetOf<String>()
  private val pendingJoins = mutableMapOf<String, CompletableDeferred<Unit>>()
  private val handlers = mutableMapOf<String, MutableList<(JsonElement?) -> Unit>>()
  private val presenceByRoom = mutableMapOf<String, List<PresenceInfo>>()
  private val presenceListeners = mutableListOf<(List<PresenceInfo>, String) -> Unit>()
  private val reconnectListeners = mutableListOf<() -> Unit>()
  private val stateListeners = mutableListOf<(RealtimeConnectionState) -> Unit>()
  private val offlineBuffer = ArrayDeque<SocketioBufferedEvent>()
  private val sentPackets = mutableListOf<String>()

  fun wasRecovered(): Boolean = recoveredFlag

  fun isSameOrigin(): Boolean = url.isEmpty() || url == "/"

  fun desiredRooms(): Set<String> = desired.toSet()

  fun confirmedRooms(): Set<String> = confirmed.toSet()

  fun bufferedEvents(): List<SocketioBufferedEvent> = offlineBuffer.toList()

  fun emittedPackets(): List<String> = sentPackets.toList()

  private fun transition(next: RealtimeConnectionState) {
    if (state == next) return
    state = next
    stateListeners.toList().forEach { it(next) }
  }

  private fun emitNow(
    event: String,
    payload: JsonElement?,
  ) {
    val packet =
      SocketIoPacket(
        type = SocketIoPacketType.Event,
        data =
          buildJsonArray {
            add(JsonPrimitive(event))
            if (payload != null) add(payload)
          },
      )
    val encoded = encodeSocketIoPacket(packet)
    sentPackets += encoded
    wireDriver?.emitFrame(event, payload, encoded)
  }

  fun handleConnect(recovered: Boolean = false) {
    if (manuallyDisconnected) return
    val isReconnect = hasConnectedOnce
    hasConnectedOnce = true
    recoveredFlag = recovered
    transition(RealtimeConnectionState.Connected)

    // Re-join every desired room on connect / reconnect.
    for (roomId in desired.toList()) {
      if (roomId !in confirmed) {
        emitNow(EVENT_JOIN, buildJsonObject { put("room", roomId) })
      }
    }

    // Flush offline FIFO buffer.
    while (offlineBuffer.isNotEmpty()) {
      val item = offlineBuffer.removeFirst()
      if (item.roomId == null) {
        emitNow(item.event, item.data)
      } else {
        emitNow(
          EVENT_ROOM_SEND,
          buildJsonObject {
            put("room", item.roomId)
            put("event", item.event)
            put("data", item.data ?: JsonNull)
          },
        )
      }
    }

    if (isReconnect) {
      reconnectListeners.toList().forEach { it() }
    }
  }

  fun handleDisconnect(reason: String = "transport close") {
    recoveredFlag = false
    confirmed.clear()
    val pending = pendingJoins.entries.toList()
    pendingJoins.clear()
    for ((room, deferred) in pending) {
      deferred.completeExceptionally(IllegalStateException("Disconnected while joining room '$room': $reason"))
    }
    val terminal =
      manuallyDisconnected || reason == "io client disconnect" || reason == "io server disconnect"
    if (terminal || !options.autoReconnect) {
      transition(RealtimeConnectionState.Disconnected)
    } else {
      transition(RealtimeConnectionState.Reconnecting)
    }
  }

  fun handleReconnectFailed() {
    transition(RealtimeConnectionState.Disconnected)
  }

  fun handleRawPacket(raw: String) {
    val packet = decodeSocketIoPacket(raw)
    if (packet.type != SocketIoPacketType.Event) return
    val arr = packet.data as? JsonArray ?: return
    val event = (arr.firstOrNull() as? JsonPrimitive)?.contentOrNull ?: return
    val payload = arr.getOrNull(1)
    handleServerEvent(event, payload)
  }

  fun handleServerEvent(
    event: String,
    data: JsonElement? = null,
  ) {
    if (event.startsWith(RESERVED_PREFIX)) {
      val obj = data as? JsonObject
      val room = (obj?.get("room") as? JsonPrimitive)?.contentOrNull
      when (event) {
        EVENT_JOINED -> {
          if (room != null) {
            confirmed += room
            pendingJoins.remove(room)?.complete(Unit)
          }
        }
        EVENT_LEFT -> {
          if (room != null) {
            confirmed.remove(room)
            presenceByRoom.remove(room)
          }
        }
        EVENT_JOIN_DENIED -> {
          if (room != null) {
            desired.remove(room)
            confirmed.remove(room)
            val rawReason = (obj["reason"] as? JsonPrimitive)?.contentOrNull ?: "Join denied for room '$room'"
            val safeReason = redactLogText(rawReason)
            pendingJoins.remove(room)?.completeExceptionally(IllegalStateException(safeReason))
          }
        }
        EVENT_PRESENCE -> {
          if (room != null) {
            val members = parsePresenceList(obj["presence"])
            presenceByRoom[room] = members
            presenceListeners.toList().forEach { it(members, room) }
          }
        }
      }
      // Reserved molecule:* events are NEVER dispatched to app on() handlers.
      return
    }
    handlers[event]?.toList()?.forEach { it(data) }
  }

  private fun parsePresenceList(raw: JsonElement?): List<PresenceInfo> {
    val arr = raw as? JsonArray ?: return emptyList()
    return arr.mapNotNull { entry ->
      val obj = entry as? JsonObject ?: return@mapNotNull null
      val id = (obj["clientId"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
      val meta =
        (obj["metadata"] as? JsonObject)?.mapValues { it.value } ?: emptyMap()
      PresenceInfo(clientId = id, metadata = meta)
    }
  }

  override suspend fun joinRoom(roomId: String) {
    require(roomId.isNotBlank()) { "roomId must not be blank" }
    desired += roomId
    if (roomId in confirmed) return
    val existing = pendingJoins[roomId]
    if (existing != null) {
      existing.await()
      return
    }
    val deferred = CompletableDeferred<Unit>()
    pendingJoins[roomId] = deferred
    if (isConnected()) {
      emitNow(EVENT_JOIN, buildJsonObject { put("room", roomId) })
    }
    deferred.await()
  }

  override suspend fun leaveRoom(roomId: String) {
    desired.remove(roomId)
    confirmed.remove(roomId)
    presenceByRoom.remove(roomId)
    pendingJoins.remove(roomId)?.completeExceptionally(IllegalStateException("Left room '$roomId' before join completed"))
    if (isConnected()) {
      emitNow(EVENT_LEAVE, buildJsonObject { put("room", roomId) })
    }
  }

  override suspend fun send(
    event: String,
    data: JsonElement?,
  ) {
    if (isConnected()) {
      emitNow(event, data)
    } else if (config.bufferEvents && offlineBuffer.size < config.maxBufferSize) {
      offlineBuffer.addLast(SocketioBufferedEvent(roomId = null, event = event, data = data))
    }
  }

  override suspend fun sendTo(
    roomId: String,
    event: String,
    data: JsonElement?,
  ) {
    if (isConnected()) {
      emitNow(
        EVENT_ROOM_SEND,
        buildJsonObject {
          put("room", roomId)
          put("event", event)
          put("data", data ?: JsonNull)
        },
      )
    } else if (config.bufferEvents && offlineBuffer.size < config.maxBufferSize) {
      offlineBuffer.addLast(SocketioBufferedEvent(roomId = roomId, event = event, data = data))
    }
  }

  override fun on(
    event: String,
    handler: (JsonElement?) -> Unit,
  ) {
    handlers.getOrPut(event) { mutableListOf() } += handler
  }

  override fun off(
    event: String,
    handler: ((JsonElement?) -> Unit)?,
  ) {
    if (handler == null) {
      handlers.remove(event)
    } else {
      handlers[event]?.remove(handler)
    }
  }

  override fun getPresence(roomId: String): List<PresenceInfo> = presenceByRoom[roomId].orEmpty()

  override fun onPresenceChange(handler: (presence: List<PresenceInfo>, roomId: String) -> Unit): () -> Unit {
    presenceListeners += handler
    return { presenceListeners.remove(handler) }
  }

  override fun disconnect() {
    manuallyDisconnected = true
    recoveredFlag = false
    desired.clear()
    confirmed.clear()
    presenceByRoom.clear()
    offlineBuffer.clear()
    val pending = pendingJoins.entries.toList()
    pendingJoins.clear()
    for ((room, deferred) in pending) {
      deferred.completeExceptionally(IllegalStateException("Disconnected before joining room '$room'"))
    }
    wireDriver?.onDisconnect()
    transition(RealtimeConnectionState.Disconnected)
  }

  override fun isConnected(): Boolean = state == RealtimeConnectionState.Connected

  override fun getState(): RealtimeConnectionState = state

  override fun onReconnect(handler: () -> Unit): () -> Unit {
    reconnectListeners += handler
    return { reconnectListeners.remove(handler) }
  }

  override fun onStateChange(handler: (RealtimeConnectionState) -> Unit): () -> Unit {
    stateListeners += handler
    return { stateListeners.remove(handler) }
  }
}

class SocketioRealtimeProvider(
  val config: SocketioConfig = SocketioConfig(),
  private val wireDriverFactory: (String, RealtimeConnectionOptions, SocketioConfig) -> SocketioWireDriver? = { _, _, _ -> null },
) : RealtimeClientProvider {
  val name: String = "socketio"

  override suspend fun connect(
    url: String,
    options: RealtimeConnectionOptions,
  ): RealtimeConnection =
    SocketioRealtimeConnection(
      url = url,
      options = options,
      config = config,
      wireDriver = wireDriverFactory(url, options, config),
    )
}

// ============================================================================
// 31. @molecule/app-rich-text-quill
// ============================================================================

data class QuillOptions(
  val theme: String = "snow",
  val toolbarPreset: String? = "standard",
  val toolbarEnabled: Boolean = true,
  val readOnly: Boolean = false,
  val placeholder: String = "",
  val domAvailable: Boolean = true,
)

val quillToolbars: Map<String, RichTextToolbarPreset> = DefaultRichTextToolbars.all

fun toolbarConfigToQuill(preset: RichTextToolbarPreset): List<List<String>> = preset.groups.map { group -> group.map { it.wire } }

private val QUILL_UNSAFE_BLOCK_REGEX =
  Regex(
    """<(script|style|iframe|object|embed|svg|form|meta|link)\b[^>]*>.*?</\1>""",
    setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
  )
private val QUILL_UNSAFE_VOID_REGEX =
  Regex("""<(script|iframe|object|embed|svg|meta|link|base)\b[^>]*/?>""", RegexOption.IGNORE_CASE)
private val QUILL_EVENT_ATTR_REGEX =
  Regex("""\s+on[a-z0-9_-]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)""", RegexOption.IGNORE_CASE)
private val QUILL_UNSAFE_PROTO_REGEX =
  Regex("""(href|src)\s*=\s*(["']?)\s*(javascript|vbscript|data\s*:\s*text/html)[^"'\s>]*\2""", RegexOption.IGNORE_CASE)

private fun sanitizeQuillHtml(rawHtml: String): String =
  rawHtml
    .replace(QUILL_UNSAFE_BLOCK_REGEX, "")
    .replace(QUILL_UNSAFE_VOID_REGEX, "")
    .replace(QUILL_EVENT_ATTR_REGEX, "")
    .replace(QUILL_UNSAFE_PROTO_REGEX, "$1=\"\"")

class QuillRichTextEditor(
  val editorOptions: RichTextEditorOptions,
  val quillOptions: QuillOptions,
) : RichTextEditorController {
  private val delegate =
    DefaultRichTextEditor(
      editorOptions.copy(
        initialValue =
          if (editorOptions.initialValue.html.isNotEmpty()) {
            val safe = sanitizeQuillHtml(editorOptions.initialValue.html)
            htmlToRichTextValue(safe)
          } else {
            editorOptions.initialValue
          },
      ),
    )

  var toolbarAttached: Boolean = quillOptions.toolbarEnabled
    private set
  var siblingToolbarRemoved: Boolean = false
    private set
  var containerCleared: Boolean = false
    private set
  var isDestroyed: Boolean = false
    private set

  fun resolvedQuillToolbar(): List<List<String>>? = if (!quillOptions.toolbarEnabled) null else toolbarConfigToQuill(editorOptions.toolbar)

  override fun getValue(): RichTextValue = delegate.getValue()

  override fun setValue(
    value: RichTextValue,
    source: RichTextChangeSource,
  ) {
    if (isDestroyed) return
    val safeValue =
      if (value.html.isNotEmpty()) {
        htmlToRichTextValue(sanitizeQuillHtml(value.html))
      } else {
        textToRichTextValue(value.text)
      }
    delegate.setValue(safeValue, source)
  }

  override fun insertText(
    index: Int,
    text: String,
    source: RichTextChangeSource,
  ) {
    if (isDestroyed) return
    delegate.insertText(index, text, source)
  }

  override fun insertHtml(
    index: Int,
    html: String,
    source: RichTextChangeSource,
  ) {
    if (isDestroyed) return
    delegate.insertHtml(index, sanitizeQuillHtml(html), source)
  }

  override fun deleteText(
    index: Int,
    length: Int,
    source: RichTextChangeSource,
  ) {
    if (isDestroyed) return
    delegate.deleteText(index, length, source)
  }

  override fun format(
    format: RichTextFormatType,
    value: Any?,
  ) {
    if (isDestroyed) return
    delegate.format(format, value)
  }

  override fun formatText(
    index: Int,
    length: Int,
    format: RichTextFormatType,
    value: Any?,
  ) {
    if (isDestroyed) return
    delegate.formatText(index, length, format, value)
  }

  override fun removeFormat(
    index: Int,
    length: Int,
  ) {
    if (isDestroyed) return
    delegate.removeFormat(index, length)
  }

  override fun getSelection(): RichTextRange? = delegate.getSelection()

  override fun setSelection(range: RichTextRange?) {
    if (isDestroyed) return
    delegate.setSelection(range)
  }

  override fun focus() {
    if (isDestroyed) return
    delegate.focus()
  }

  override fun blur() {
    if (isDestroyed) return
    delegate.blur()
  }

  override fun hasFocus(): Boolean = delegate.hasFocus()

  override fun enable(enabled: Boolean) {
    if (isDestroyed) return
    delegate.enable(enabled)
  }

  override fun isEnabled(): Boolean = delegate.isEnabled()

  override fun on(
    event: RichTextEventType,
    handler: (RichTextChangeSource) -> Unit,
  ): () -> Unit = delegate.on(event, handler)

  override fun destroy() {
    if (isDestroyed) return
    isDestroyed = true
    toolbarAttached = false
    siblingToolbarRemoved = true
    containerCleared = true
    delegate.destroy()
  }
}

class QuillRichTextProvider(
  val defaultOptions: QuillOptions = QuillOptions(),
) : RichTextProvider {
  override val name: String = "quill"

  override fun getToolbarPresets(): Map<String, RichTextToolbarPreset> = quillToolbars

  override fun htmlToValue(html: String): RichTextValue {
    // Fail-closed when DOM/sanitizer environment is unavailable (e.g. SSR).
    if (!defaultOptions.domAvailable) return createEmptyRichTextValue()
    return htmlToRichTextValue(sanitizeQuillHtml(html))
  }

  override fun textToValue(text: String): RichTextValue = textToRichTextValue(text)

  override fun createEditor(options: RichTextEditorOptions): RichTextEditorController {
    val preset =
      defaultOptions.toolbarPreset?.let { quillToolbars[it] } ?: options.toolbar
    val resolvedOptions =
      options.copy(
        readOnly = options.readOnly || defaultOptions.readOnly,
        placeholder = options.placeholder.ifEmpty { defaultOptions.placeholder },
        toolbar = if (options.toolbar == DefaultRichTextToolbars.standard) preset else options.toolbar,
      )
    return QuillRichTextEditor(resolvedOptions, defaultOptions)
  }
}

// ============================================================================
// 32. @molecule/app-tour-shepherd
// ============================================================================

data class ShepherdLabels(
  val back: String = "Back",
  val next: String = "Next",
  val done: String = "Done",
)

data class ShepherdConfig(
  val overlay: Boolean = true,
  val showButtons: Boolean = true,
  val labels: ShepherdLabels = ShepherdLabels(),
)

data class ShepherdStepButton(
  val label: String,
  val action: String,
)

data class ShepherdStepDescriptor(
  val id: String,
  val title: String,
  val text: String,
  val attachTarget: String,
  val attachOn: String,
  val buttons: List<ShepherdStepButton>,
)

class ShepherdTour(
  override val options: TourOptions,
  private val config: ShepherdConfig,
) : Tour {
  private var generation = 0
  override var active by mutableStateOf(false)
    private set
  override var index by mutableStateOf(0)
    private set
  override var preparing by mutableStateOf(false)
    private set

  override fun hasOverlay(): Boolean = options.overlayOverride ?: config.overlay

  override fun hasButtons(): Boolean = options.showButtonsOverride ?: config.showButtons

  fun stepDescriptors(): List<ShepherdStepDescriptor> {
    val showBtns = hasButtons()
    val lastIdx = options.steps.lastIndex
    return options.steps.mapIndexed { i, step ->
      val buttons =
        if (!showBtns) {
          emptyList()
        } else {
          buildList {
            if (i > 0) add(ShepherdStepButton(label = config.labels.back, action = "back"))
            if (i < lastIdx) {
              add(ShepherdStepButton(label = config.labels.next, action = "next"))
            } else {
              add(ShepherdStepButton(label = config.labels.done, action = "complete"))
            }
          }
        }
      ShepherdStepDescriptor(
        id = "step-$i",
        title = step.title,
        text = step.content,
        attachTarget = step.target,
        attachOn = step.placement.name.lowercase(),
        buttons = buttons,
      )
    }
  }

  override suspend fun start() {
    if (options.steps.isEmpty()) return
    val ticket = ++generation
    // Sync active = true & index = 0 immediately on start() before awaiting beforeShow.
    active = true
    index = 0
    val first = options.steps[0]
    preparing = true
    try {
      first.beforeShow()
      if (generation == ticket && active) {
        first.action()
      }
    } finally {
      if (generation == ticket) preparing = false
    }
  }

  override suspend fun next() {
    // No-op on last step (must call complete() / Done).
    if (!active || index >= options.steps.lastIndex) return
    moveTo(index + 1)
  }

  override suspend fun previous() {
    if (!active || index <= 0) return
    moveTo(index - 1)
  }

  private suspend fun moveTo(targetIndex: Int) {
    if (targetIndex !in options.steps.indices) return
    val ticket = ++generation
    val entry = options.steps[targetIndex]
    preparing = true
    try {
      entry.beforeShow()
      if (generation != ticket || !active) return
      index = targetIndex
      entry.action()
    } finally {
      if (generation == ticket) preparing = false
    }
  }

  private fun finish(callback: () -> Unit) {
    if (!active && !preparing) return
    generation++
    preparing = false
    active = false
    callback()
  }

  override fun complete() = finish(options.onComplete)

  override fun cancel() = finish(options.onCancel)
}

class ShepherdTourProvider(
  val config: ShepherdConfig = ShepherdConfig(),
) : TourProvider {
  override val name: String = "shepherd"

  override fun createTour(options: TourOptions): Tour =
    ShepherdTour(
      options = options.copy(steps = options.steps.toList()),
      config = config,
    )
}

// ============================================================================
// 33. @molecule/app-virtual-scroll-tanstack
// ============================================================================

data class TanStackVirtualConfig(
  val debug: Boolean = false,
  val isScrollingResetDelay: Long = 150L,
  val useScrollendEvent: Boolean = true,
  val windowScroll: Boolean = false,
)

class TanStackVirtualScrollProvider(
  val config: TanStackVirtualConfig = TanStackVirtualConfig(),
) : VirtualScrollProvider {
  val name: String = "tanstack"

  override fun createVirtualizer(
    viewport: Int,
    configuration: VirtualScrollOptions,
  ): Virtualizer = createMountedVirtualizer(viewport, configuration, onInitialMount = null)

  /**
   * Builds a [Virtualizer] while suppressing any re-entrant [VirtualScrollOptions.onChange]
   * callbacks fired during initial `_didMount()`, emitting once post-mount only if state changed.
   */
  fun createMountedVirtualizer(
    viewport: Int,
    configuration: VirtualScrollOptions,
    onInitialMount: ((Virtualizer) -> Unit)? = null,
  ): Virtualizer {
    var mounting = true
    var changedDuringMount = false
    val userOnChange = configuration.onChange
    val wrappedOptions =
      configuration.copy(
        onChange = { instance ->
          if (mounting) {
            changedDuringMount = true
          } else {
            userOnChange(instance)
          }
        },
      )
    val virtualizer = Virtualizer(viewport, wrappedOptions)
    try {
      onInitialMount?.invoke(virtualizer)
    } finally {
      mounting = false
    }
    if (changedDuringMount) {
      userOnChange(virtualizer)
    }
    return virtualizer
  }

  fun normalizeItemKey(rawKey: Any): String =
    when (rawKey) {
      is Long -> rawKey.toString()
      is Int -> rawKey.toString()
      else -> rawKey.toString()
    }
}
