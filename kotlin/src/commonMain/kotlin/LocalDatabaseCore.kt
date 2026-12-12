package dev.molecule

enum class LocalDbErrorCode {
  Unavailable,
  QuotaExceeded,
  SchemaTooNew,
  MigrationFailed,
  Closed,
  Invalid,
  IoError,
  Unknown,
}

class LocalDbError(
  val code: LocalDbErrorCode,
  message: String,
  cause: Throwable? = null,
) : RuntimeException(message, cause)

data class WireError(
  val code: String,
  val message: String,
)

fun isQuotaError(error: Throwable?): Boolean {
  if (error == null) return false
  if (error is LocalDbError && error.code == LocalDbErrorCode.QuotaExceeded) return true
  val msg = (error.message ?: "").lowercase()
  return "sqlite_full" in msg || "quota" in msg || "disk full" in msg || "database or disk is full" in msg
}

fun toLocalDbError(
  error: Throwable,
  sqliteErrorCode: Int? = null,
  fallbackCode: LocalDbErrorCode = LocalDbErrorCode.Unknown,
): LocalDbError {
  if (error is LocalDbError) return error
  if (sqliteErrorCode != null && (sqliteErrorCode == 13 || (sqliteErrorCode and 0xFF) == 13)) {
    return LocalDbError(LocalDbErrorCode.QuotaExceeded, error.message ?: "SQLite quota exceeded", error)
  }
  if (isQuotaError(error)) {
    return LocalDbError(LocalDbErrorCode.QuotaExceeded, error.message ?: "Storage quota exceeded", error)
  }
  val msg = (error.message ?: "").lowercase()
  if ("closed" in msg) {
    return LocalDbError(LocalDbErrorCode.Closed, error.message ?: "Database is closed", error)
  }
  return LocalDbError(fallbackCode, error.message ?: "Local database error", error)
}

fun toWire(error: LocalDbError): WireError = WireError(code = error.code.name, message = error.message ?: error.code.name)

fun fromWire(wire: WireError): LocalDbError {
  val code = LocalDbErrorCode.entries.firstOrNull { it.name == wire.code } ?: LocalDbErrorCode.Unknown
  return LocalDbError(code, wire.message)
}

fun describeError(error: Throwable?): String =
  when (error) {
    null -> "Unknown database error"
    is LocalDbError -> "[${error.code.name}] ${error.message}"
    else -> error.message ?: error::class.simpleName ?: "Database error"
  }

data class SqlRunResult(
  val changes: Int,
  val lastInsertRowId: Long = 0L,
)

data class LocalDatabaseInfo(
  val name: String,
  val backend: String,
  val persistent: Boolean,
  val engine: String,
  val fts5: Boolean = false,
  val schemaVersion: Int = 0,
  val role: String = "owner",
  val attempts: Int = 1,
  val supersededBackends: List<String> = emptyList(),
)

enum class LocalDatabaseEvent { OwnerChanged, Destroyed }

data class LocalDbMigration(
  val version: Int,
  val name: String = "v$version",
  val sql: String,
)

data class MigrationResult(
  val fromVersion: Int,
  val toVersion: Int,
  val applied: List<Int>,
)

fun orderMigrations(migrations: List<LocalDbMigration>): List<LocalDbMigration> {
  val seen = mutableSetOf<Int>()
  for (m in migrations) {
    if (m.version <= 0) {
      throw LocalDbError(LocalDbErrorCode.Invalid, "Migration version must be positive: ${m.version}")
    }
    if (!seen.add(m.version)) {
      throw LocalDbError(LocalDbErrorCode.Invalid, "Duplicate migration version: ${m.version}")
    }
  }
  return migrations.sortedBy { it.version }
}

interface MigrationTarget {
  fun getUserVersion(): Int

  fun setUserVersion(version: Int)

  fun <T> inTransaction(block: () -> T): T

  fun executeMigrationSql(sql: String)
}

fun runMigrations(
  target: MigrationTarget,
  migrations: List<LocalDbMigration>,
): MigrationResult {
  if (migrations.isEmpty()) {
    val current = target.getUserVersion()
    return MigrationResult(fromVersion = current, toVersion = current, applied = emptyList())
  }
  val ordered = orderMigrations(migrations)
  val from = target.getUserVersion()
  val newest = ordered.last().version
  if (from > newest) {
    throw LocalDbError(
      LocalDbErrorCode.SchemaTooNew,
      "Database schema version $from is newer than supported version $newest",
    )
  }
  val applied = mutableListOf<Int>()
  var current = from
  for (m in ordered) {
    if (m.version <= current) continue
    try {
      target.inTransaction {
        target.executeMigrationSql(m.sql)
        target.setUserVersion(m.version)
      }
      current = m.version
      applied += m.version
    } catch (t: Throwable) {
      if (t is LocalDbError) throw t
      throw LocalDbError(
        LocalDbErrorCode.MigrationFailed,
        "Migration ${m.version} (${m.name}) failed: ${t.message}",
        t,
      )
    }
  }
  return MigrationResult(fromVersion = from, toVersion = current, applied = applied)
}

data class OpenLocalDatabaseOptions(
  val name: String,
  val migrations: List<LocalDbMigration> = emptyList(),
)

data class LocalStorageEstimate(
  val usageBytes: Long = 0L,
  val quotaBytes: Long = 0L,
)

interface ManagedLocalDatabase : LocalDatabase {
  val name: String

  fun execRun(
    sql: String,
    vararg params: Any?,
  ): SqlRunResult

  fun execNamed(
    sql: String,
    params: Map<String, Any?>,
  ): SqlRunResult

  fun execMany(
    sql: String,
    paramSets: List<List<Any?>>,
  ): List<SqlRunResult>

  fun info(): LocalDatabaseInfo

  fun subscribe(listener: (LocalDatabaseEvent) -> Unit): () -> Unit

  fun destroy()
}

interface LocalDatabaseProvider {
  suspend fun open(options: OpenLocalDatabaseOptions): ManagedLocalDatabase

  suspend fun destroy(name: String)

  suspend fun estimate(): LocalStorageEstimate? = null

  suspend fun requestPersistence(): Boolean = false
}

val localDatabaseProviderKey = Key<LocalDatabaseProvider>("local-database-provider")

fun Registry.setLocalDatabaseProvider(provider: LocalDatabaseProvider) = bond(localDatabaseProviderKey, provider)

fun Registry.hasLocalDatabaseProvider(): Boolean = isBonded(localDatabaseProviderKey)

fun Registry.getLocalDatabaseProvider(): LocalDatabaseProvider =
  get(localDatabaseProviderKey)
    ?: throw LocalDbError(LocalDbErrorCode.Unavailable, "Local database provider is not bonded.")

suspend fun Registry.openLocalDatabase(options: OpenLocalDatabaseOptions): ManagedLocalDatabase = getLocalDatabaseProvider().open(options)

suspend fun Registry.destroyLocalDatabase(name: String) = getLocalDatabaseProvider().destroy(name)

suspend fun Registry.estimateLocalStorage(): LocalStorageEstimate? = get(localDatabaseProviderKey)?.estimate()

suspend fun Registry.requestLocalPersistence(): Boolean = get(localDatabaseProviderKey)?.requestPersistence() ?: false

fun splitSqlStatements(sql: String): List<String> {
  val out = mutableListOf<String>()
  val sb = StringBuilder()
  var inSingle = false
  var inDouble = false
  var i = 0
  while (i < sql.length) {
    val ch = sql[i]
    when {
      ch == '\'' && !inDouble -> {
        inSingle = !inSingle
        sb.append(ch)
      }
      ch == '"' && !inSingle -> {
        inDouble = !inDouble
        sb.append(ch)
      }
      ch == ';' && !inSingle && !inDouble -> {
        val stmt = sb.toString().trim()
        if (stmt.isNotEmpty()) out += stmt
        sb.clear()
      }
      else -> sb.append(ch)
    }
    i++
  }
  val tail = sb.toString().trim()
  if (tail.isNotEmpty()) out += tail
  return out
}

fun rewriteNamedSqlParams(
  sql: String,
  params: Map<String, Any?>,
): Pair<String, List<Any?>> {
  val ordered = mutableListOf<Any?>()
  val sb = StringBuilder(sql.length)
  var inSingle = false
  var inDouble = false
  var i = 0
  while (i < sql.length) {
    val ch = sql[i]
    if (ch == '\'' && !inDouble) {
      inSingle = !inSingle
      sb.append(ch)
      i++
    } else if (ch == '"' && !inSingle) {
      inDouble = !inDouble
      sb.append(ch)
      i++
    } else if (!inSingle && !inDouble && (ch == ':' || ch == '$') && i + 1 < sql.length && (sql[i + 1].isLetter() || sql[i + 1] == '_')) {
      var j = i + 1
      while (j < sql.length && (sql[j].isLetterOrDigit() || sql[j] == '_')) j++
      val key = sql.substring(i + 1, j)
      if (key !in params) {
        throw LocalDbError(LocalDbErrorCode.Invalid, "Missing named SQL parameter '$key'")
      }
      ordered += params[key]
      sb.append('?')
      i = j
    } else {
      sb.append(ch)
      i++
    }
  }
  return sb.toString() to ordered
}
