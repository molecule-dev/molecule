package dev.molecule

interface BlobStore {
  fun put(
    key: String,
    data: ByteArray,
  ): Long

  fun get(key: String): ByteArray?

  fun delete(key: String): Boolean

  fun usage(): Long
}

interface LocalDatabase : AutoCloseable {
  fun exec(
    sql: String,
    vararg params: Any?,
  ): Int

  fun query(
    sql: String,
    vararg params: Any?,
  ): List<Map<String, Any?>>

  fun <T> transaction(action: LocalDatabase.() -> T): T
}

object Persistence {
  val secure = Key<Storage>("secure")
  val blobs = Key<BlobStore>("local-blob-store")
  val database = Key<LocalDatabase>("local-database")
}

class DatabaseBlobs(
  private val db: LocalDatabase,
) : BlobStore {
  init {
    db.exec("CREATE TABLE IF NOT EXISTS molecule_blobs (id TEXT PRIMARY KEY, payload BLOB NOT NULL)")
  }

  override fun put(
    key: String,
    data: ByteArray,
  ): Long {
    db.exec("INSERT OR REPLACE INTO molecule_blobs(id, payload) VALUES (?, ?)", key, data)
    return data.size.toLong()
  }

  override fun get(key: String) =
    db.query("SELECT payload FROM molecule_blobs WHERE id = ?", key).singleOrNull()?.get("payload") as ByteArray?

  override fun delete(key: String) = db.exec("DELETE FROM molecule_blobs WHERE id = ?", key) == 1

  override fun usage() =
    (db.query("SELECT coalesce(sum(length(payload)), 0) AS bytes FROM molecule_blobs").single().getValue("bytes") as Number).toLong()
}
