package dev.molecule

import android.content.Context
import android.database.Cursor
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteCursor
import android.database.sqlite.SQLiteDatabase
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

private const val KEYSTORE = "AndroidKeyStore"
private const val KEY_ALIAS = "dev.molecule.app.storage.v1"

class AndroidSecureStorage(
  private val backing: Storage,
) : Storage {
  private val encrypted by lazy {
    val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
    val key =
      store.getKey(KEY_ALIAS, null) as? SecretKey ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
        init(
          KeyGenParameterSpec
            .Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build(),
        )
        generateKey()
      }
    SecureStorage(backing, key)
  }

  override fun keys() = encrypted.keys()

  override fun get(key: String) = encrypted.get(key)

  override fun put(
    key: String,
    value: String,
  ) = encrypted.put(key, value)

  override fun remove(key: String) = encrypted.remove(key)
}

class AndroidDatabase(
  context: Context,
) : LocalDatabase {
  private val database = context.openOrCreateDatabase("molecule.db", Context.MODE_PRIVATE, null)

  override fun exec(
    sql: String,
    vararg params: Any?,
  ): Int =
    database.compileStatement(sql).use { stmt ->
      params.forEachIndexed { index, item -> DatabaseUtils.bindObjectToProgram(stmt, index + 1, item) }
      stmt.executeUpdateDelete()
    }

  override fun query(
    sql: String,
    vararg params: Any?,
  ): List<Map<String, Any?>> {
    val factory =
      SQLiteDatabase.CursorFactory { _, driver, table, query ->
        params.forEachIndexed { index, item -> DatabaseUtils.bindObjectToProgram(query, index + 1, item) }
        SQLiteCursor(driver, table, query)
      }
    return database.rawQueryWithFactory(factory, sql, emptyArray(), "").use { cursor ->
      val columns = cursor.columnNames
      buildList {
        while (cursor.moveToNext()) {
          add(
            buildMap {
              columns.forEachIndexed { index, key ->
                put(
                  key,
                  when (cursor.getType(index)) {
                    Cursor.FIELD_TYPE_NULL -> null
                    Cursor.FIELD_TYPE_BLOB -> cursor.getBlob(index)
                    Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(index)
                    Cursor.FIELD_TYPE_FLOAT -> cursor.getDouble(index)
                    else -> cursor.getString(index)
                  },
                )
              }
            },
          )
        }
      }
    }
  }

  override fun <T> transaction(action: LocalDatabase.() -> T): T {
    check(!database.inTransaction()) { "Nested transactions are not supported" }
    database.beginTransaction()
    try {
      return action().also { database.setTransactionSuccessful() }
    } finally {
      database.endTransaction()
    }
  }

  override fun close() = database.close()
}
