package dev.molecule

import java.sql.DriverManager
import java.sql.PreparedStatement
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The host supplies a key from its platform keystore. Associated data prevents swapping ciphertext between keys. */
class SecureStorage(
  private val backing: Storage,
  private val secret: SecretKey,
) : Storage {
  override fun put(
    key: String,
    value: String,
  ) {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, secret)
    require(cipher.iv.size == 12)
    cipher.updateAAD(key.encodeToByteArray())
    val encoded = cipher.iv + cipher.doFinal(value.encodeToByteArray())
    backing.put(key, Base64.getEncoder().encodeToString(encoded))
  }

  override fun get(key: String): String? {
    val bytes = Base64.getDecoder().decode(backing.get(key) ?: return null)
    require(bytes.size >= 28)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, secret, GCMParameterSpec(128, bytes, 0, 12))
    cipher.updateAAD(key.encodeToByteArray())
    return cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
  }

  override fun remove(key: String) = backing.remove(key)
}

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
