package dev.molecule

import java.sql.DriverManager
import java.sql.PreparedStatement

class SqliteDatabase(
  path: String,
) : LocalDatabase {
  private val connection = DriverManager.getConnection("jdbc:sqlite:$path")

  private fun <T> statement(
    sql: String,
    params: Array<out Any?>,
    block: (PreparedStatement) -> T,
  ): T =
    connection.prepareStatement(sql).use { stmt ->
      params.forEachIndexed { index, value -> stmt.setObject(index + 1, value) }
      block(stmt)
    }

  @Synchronized
  override fun exec(
    sql: String,
    vararg params: Any?,
  ) = statement(sql, params) { it.executeUpdate() }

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
  override fun close() = connection.close()
}
