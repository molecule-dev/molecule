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

data class BlobSimulate(
  val opfsBlocked: Boolean = false,
  val indexedDbBlocked: Boolean = false,
  val disableOpfsMove: Boolean = false,
  val quotaBytes: Long? = null,
)

class MemoryBlobStore(
  private val storeName: String,
  private val data: MutableMap<String, ByteArray>,
  private val backend: BlobBackend = BlobBackend.Memory,
  private val persistent: Boolean = false,
  private val attempts: List<BlobAttempt> = listOf(BlobAttempt(backend, true, 0L)),
  private val quotaBytes: Long? = null,
  private val onDestroyAccount: () -> Unit = {},
) : LocalBlobStore {
  private var closed = false
  override val info: BlobStoreInfo
    get() {
      checkOpen()
      return BlobStoreInfo(storeName, backend, persistent, attempts)
    }

  private fun checkOpen() {
    if (closed) throw LocalBlobError(BlobErrorCode.Closed, "Blob store '$storeName' is closed")
  }

  override suspend fun put(
    key: String,
    chunks: Flow<ByteArray>,
  ): Long {
    checkOpen()
    val storageKey = blobStorageKey(key, file = true)
    val parts = mutableListOf<ByteArray>()
    var total = 0L
    chunks.collect { chunk ->
      checkOpen()
      parts.add(chunk.copyOf())
      total += chunk.size.toLong()
    }
    val existing = data[storageKey]?.size?.toLong() ?: 0L
    val currentTotal = data.values.sumOf { it.size.toLong() }
    if (quotaBytes != null && currentTotal - existing + total > quotaBytes) {
      throw LocalBlobError(BlobErrorCode.QuotaExceeded, "Blob store quota exceeded")
    }
    val combined = ByteArray(total.toInt())
    var offset = 0
    for (part in parts) {
      part.copyInto(combined, offset)
      offset += part.size
    }
    data[storageKey] = combined
    return total
  }

  override suspend fun get(key: String): ByteArray? {
    checkOpen()
    val storageKey = blobStorageKey(key, file = true)
    return data[storageKey]?.copyOf()
  }

  override suspend fun stream(key: String): Flow<ByteArray>? {
    checkOpen()
    val storageKey = blobStorageKey(key, file = true)
    val bytes = data[storageKey]?.copyOf() ?: return null
    return flow {
      checkOpen()
      val chunkSize = 16 * 1024
      var offset = 0
      while (offset < bytes.size) {
        checkOpen()
        val end = minOf(offset + chunkSize, bytes.size)
        emit(bytes.copyOfRange(offset, end))
        offset = end
      }
    }
  }

  override suspend fun has(key: String): Boolean {
    checkOpen()
    return blobStorageKey(key, file = true) in data
  }

  override suspend fun delete(key: String): Boolean {
    checkOpen()
    return data.remove(blobStorageKey(key, file = true)) != null
  }

  override suspend fun usage(): BlobUsage {
    checkOpen()
    return BlobUsage(data.size.toLong(), data.values.sumOf { it.size.toLong() })
  }

  override suspend fun close() {
    closed = true
  }

  override suspend fun destroy() {
    closed = true
    data.clear()
    onDestroyAccount()
  }
}

class SimulatedWebBlobProvider(
  namespace: String = "molecule",
  private val backends: List<BlobBackend> = listOf(BlobBackend.Opfs, BlobBackend.IndexedDb),
  private val supersede: Boolean = true,
  private val simulate: BlobSimulate = BlobSimulate(),
) : LocalBlobStoreProvider {
  val namespace: String = blobNamespace(namespace)
  private val opfsAccounts = mutableMapOf<String, MutableMap<String, ByteArray>>()
  private val idbAccounts = mutableMapOf<String, MutableMap<String, ByteArray>>()

  override suspend fun open(name: String): LocalBlobStore {
    val account = blobStorageKey(name)
    val attempts = mutableListOf<BlobAttempt>()
    for (backend in backends) {
      when (backend) {
        BlobBackend.Opfs -> {
          if (simulate.opfsBlocked) {
            attempts.add(BlobAttempt(BlobBackend.Opfs, false, 0L, "OPFS blocked"))
          } else {
            attempts.add(BlobAttempt(BlobBackend.Opfs, true, 0L))
            if (supersede) idbAccounts.remove(account)
            val map = opfsAccounts.getOrPut(account) { mutableMapOf() }
            return MemoryBlobStore(
              storeName = name,
              data = map,
              backend = BlobBackend.Opfs,
              persistent = true,
              attempts = attempts.toList(),
              quotaBytes = simulate.quotaBytes,
              onDestroyAccount = {
                opfsAccounts.remove(account)
                idbAccounts.remove(account)
              },
            )
          }
        }
        BlobBackend.IndexedDb -> {
          if (simulate.indexedDbBlocked) {
            attempts.add(BlobAttempt(BlobBackend.IndexedDb, false, 0L, "IndexedDB blocked"))
          } else {
            attempts.add(BlobAttempt(BlobBackend.IndexedDb, true, 0L))
            val map = idbAccounts.getOrPut(account) { mutableMapOf() }
            return MemoryBlobStore(
              storeName = name,
              data = map,
              backend = BlobBackend.IndexedDb,
              persistent = true,
              attempts = attempts.toList(),
              quotaBytes = simulate.quotaBytes,
              onDestroyAccount = {
                opfsAccounts.remove(account)
                idbAccounts.remove(account)
              },
            )
          }
        }
        else -> attempts.add(BlobAttempt(backend, false, 0L, "Unsupported web backend"))
      }
    }
    throw LocalBlobError(
      BlobErrorCode.Unavailable,
      "No local blob store backend available: ${attempts.joinToString { "${it.backend}:${it.error}" }}",
    )
  }

  override suspend fun destroy(name: String) {
    val account = blobStorageKey(name)
    opfsAccounts.remove(account)
    idbAccounts.remove(account)
  }

  fun hasOpfsData(name: String): Boolean = opfsAccounts[blobStorageKey(name)]?.isNotEmpty() == true

  fun hasIndexedDbData(name: String): Boolean = idbAccounts[blobStorageKey(name)]?.isNotEmpty() == true
}

class MemoryBlobProvider : LocalBlobStoreProvider {
  private val accounts = mutableMapOf<String, MutableMap<String, ByteArray>>()

  override suspend fun open(name: String): LocalBlobStore {
    val account = blobStorageKey(name)
    val map = accounts.getOrPut(account) { mutableMapOf() }
    return MemoryBlobStore(
      storeName = name,
      data = map,
      backend = BlobBackend.Memory,
      persistent = false,
      onDestroyAccount = { accounts.remove(account) },
    )
  }

  override suspend fun destroy(name: String) {
    accounts.remove(blobStorageKey(name))
  }
}
