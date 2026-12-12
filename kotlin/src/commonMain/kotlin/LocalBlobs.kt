package dev.molecule
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow

enum class BlobBackend { Opfs, IndexedDb, Native, Memory, None }

enum class BlobErrorCode { QuotaExceeded, Unavailable, Closed, Invalid, Unknown }

class LocalBlobError(
  val code: BlobErrorCode,
  message: String,
  cause: Throwable? = null,
) : Exception(message, cause)

data class BlobAttempt(
  val backend: BlobBackend,
  val ok: Boolean,
  val milliseconds: Long,
  val error: String? = null,
)

data class BlobStoreInfo(
  val name: String,
  val backend: BlobBackend,
  val persistent: Boolean,
  val attempts: List<BlobAttempt>,
)

data class BlobUsage(
  val count: Long,
  val bytes: Long,
)

interface LocalBlobStoreProvider {
  suspend fun open(name: String): LocalBlobStore

  suspend fun destroy(name: String)
}

val localBlobProviderKey = Key<LocalBlobStoreProvider>("local-blob-store-provider")

interface LocalBlobStore {
  val info: BlobStoreInfo
  val name: String get() = info.name

  suspend fun put(
    key: String,
    bytes: ByteArray,
  ): Long = put(key, flow { emit(bytes) })

  suspend fun put(
    key: String,
    chunks: Flow<ByteArray>,
  ): Long

  suspend fun get(key: String): ByteArray?

  suspend fun stream(key: String): Flow<ByteArray>?

  suspend fun has(key: String): Boolean

  suspend fun delete(key: String): Boolean

  suspend fun usage(): BlobUsage

  suspend fun close()

  suspend fun destroy()
}

private val safeStorageName = Regex("[a-z0-9_-]{1,64}")

internal fun blobNamespace(namespace: String) =
  namespace.trim().also {
    if (!safeStorageName.matches(it)) throw LocalBlobError(BlobErrorCode.Invalid, "Invalid storage namespace")
  }

internal fun blobStorageKey(
  name: String,
  file: Boolean = false,
): String {
  val bytes = name.encodeToByteArray()
  if (bytes.size !in 1..100 || bytes.decodeToString() != name) throw LocalBlobError(BlobErrorCode.Invalid, "Invalid UTF-8 blob identifier")
  if (safeStorageName.matches(name) && !name.startsWith("x-")) return if (file) "k-$name" else name
  return "x-" + bytes.joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
}

internal fun shardFor(file: String): String {
  val hash = file.fold(0x811c9dc5u) { acc, c -> (acc xor c.code.toUInt()) * 0x01000193u }
  return (hash and 255u).toString(16).padStart(2, '0')
}
