@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.await
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.khronos.webgl.Int8Array
import org.khronos.webgl.get
import org.khronos.webgl.set
import kotlin.js.Promise
import kotlin.time.TimeSource

@JsFun(
  """async (ns, account, create) => {
  let root = await navigator.storage.getDirectory()
  for (const segment of [ns, account, 'blobs']) {
    root = await root.getDirectoryHandle(segment, { create })
  }
  return root
}""",
)
private external fun opfsDirectory(
  ns: String,
  account: String,
  create: Boolean,
): Promise<JsAny>

@JsFun(
  """async (ns, account) => {
  try {
    if (!navigator.storage?.getDirectory) return
    const root = await navigator.storage.getDirectory()
    const app = await root.getDirectoryHandle(ns)
    const user = await app.getDirectoryHandle(account)
    await user.removeEntry('blobs', { recursive: true })
  } catch (e) {
    if (e.name !== 'NotFoundError') throw e
  }
}""",
)
private external fun clearOpfs(
  ns: String,
  account: String,
): Promise<JsAny?>

@JsFun(
  """async (dir, shard, file, action) => {
  try {
    const sub = await dir.getDirectoryHandle(shard, { create: action === 'write' })
    if (action === 'delete') {
      await sub.removeEntry(file)
      return true
    }
    const entry = await sub.getFileHandle(file, { create: action === 'write' })
    return action === 'write' ? await entry.createWritable() : await entry.getFile()
  } catch (e) {
    if (e.name === 'NotFoundError' && action !== 'write') return null
    throw e
  }
}""",
)
private external fun opfsEntry(
  dir: JsAny,
  shard: String,
  file: String,
  action: String,
): Promise<JsAny?>

@JsFun(
  """async (dir) => {
  let count = 0,
    bytes = 0
  for await (const sub of dir.values()) {
    if (sub.kind !== 'directory' || !/^[a-f0-9]{2}$/.test(sub.name)) continue
    for await (const handle of sub.values()) {
      if (handle.kind !== 'file' || !/^[kx]-/.test(handle.name)) continue
      bytes += (await handle.getFile()).size
      count++
    }
  }
  return [count, bytes]
}""",
)
private external fun opfsUsage(dir: JsAny): Promise<JsArray<JsNumber>>

@JsFun(
  """(name, remove) =>
  new Promise((resolve, reject) => {
    if (remove && !globalThis.indexedDB) {
      resolve(null)
      return
    }
    const req = remove ? indexedDB.deleteDatabase(name) : indexedDB.open(name, 1)
    req.onupgradeneeded = () => {
      req.result.createObjectStore('blobs')
      req.result.createObjectStore('sizes')
    }
    req.onerror = () => reject(req.error)
    req.onblocked = () => reject(new Error('Blob database blocked'))
    req.onsuccess = () => {
      const db = req.result
      if (db) db.onversionchange = () => db.close()
      resolve(db)
    }
  })""",
)
private external fun idbOpen(
  name: String,
  remove: Boolean,
): Promise<JsAny?>

@JsFun(
  """(db, action, key, chunks) =>
  new Promise((resolve, reject) => {
    const write = ['put', 'delete', 'probe'].includes(action)
    const tx = db.transaction(['blobs', 'sizes'], write ? 'readwrite' : 'readonly')
    const blobs = tx.objectStore('blobs'),
      sizes = tx.objectStore('sizes')
    let result = null
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(tx.error || new Error('Blob transaction aborted'))
    try {
      if (action === 'put' || action === 'probe') {
        const blob = new Blob(chunks)
        blobs.put(blob, key)
        sizes.put(blob.size, key)
        if (action === 'probe') {
          blobs.delete(key)
          sizes.delete(key)
        }
      } else if (action === 'get') {
        const req = blobs.get(key)
        req.onsuccess = () => {
          result = req.result ?? null
        }
      } else if (action === 'delete') {
        const req = sizes.count(key)
        req.onsuccess = () => {
          result = req.result ? true : null
        }
        blobs.delete(key)
        sizes.delete(key)
      } else if (action === 'usage') {
        const req = sizes.getAll()
        req.onsuccess = () => {
          result = [req.result.length, req.result.reduce((a, b) => a + b, 0)]
        }
      }
    } catch (e) {
      tx.abort()
      reject(e)
    }
  })""",
)
private external fun idbAction(
  db: JsAny,
  action: String,
  key: String,
  chunks: JsArray<Int8Array>?,
): Promise<JsAny?>

@JsFun("db=>db.close()")
private external fun closeIdb(db: JsAny)

@JsFun("file=>file.size")
private external fun fileLength(file: JsAny): Double

@JsFun("async (file,offset)=>new Int8Array(await file.slice(offset,offset+65536).arrayBuffer())")
private external fun readSlice(
  file: JsAny,
  offset: Double,
): Promise<Int8Array>

@JsFun("async writer=>await writer.close()")
private external fun finishWriter(writer: JsAny): Promise<JsAny?>

@JsFun("writer=>writer.abort().catch(()=>{})")
private external fun abortWriter(writer: JsAny): Promise<JsAny?>

@JsFun("(writer,chunk)=>writer.write(chunk)")
private external fun writeBytes(
  writer: JsAny,
  chunk: Int8Array,
): Promise<JsAny?>

private suspend fun <T> storageOperation(block: suspend () -> T): T =
  try {
    block()
  } catch (error: CancellationException) {
    throw error
  } catch (error: LocalBlobError) {
    throw error
  } catch (error: Throwable) {
    val message = error.message.orEmpty()
    val code =
      when {
        message.contains("quota", true) -> BlobErrorCode.QuotaExceeded
        message.contains("not supported", true) || message.contains("denied", true) -> BlobErrorCode.Unavailable
        else -> BlobErrorCode.Unknown
      }
    throw LocalBlobError(code, message, error)
  }

class WebBlobProvider(
  namespace: String,
  private val backends: List<BlobBackend> = listOf(BlobBackend.Opfs, BlobBackend.IndexedDb),
) : LocalBlobStoreProvider {
  private val ns = blobNamespace(namespace)
  private val connections = mutableMapOf<String, WebBlobs>()
  private val gate = Mutex()

  init {
    require(backends.all { it == BlobBackend.Opfs || it == BlobBackend.IndexedDb })
  }

  override suspend fun open(name: String): LocalBlobStore =
    gate.withLock {
      val account = blobStorageKey(name)
      connections.remove(account)?.close()
      val attempts = mutableListOf<BlobAttempt>()
      for (backend in backends) {
        val start = TimeSource.Monotonic.markNow()
        var db: JsAny? = null
        try {
          val handle =
            if (backend == BlobBackend.Opfs) {
              val dir = opfsDirectory(ns, account, true).await<JsAny>()
              val probe = opfsEntry(dir, "probe", "check", "write").await<JsAny?>()!!
              try {
                writeBytes(probe, Int8Array(3)).await<JsAny?>()
                finishWriter(probe).await<JsAny?>()
                val file = opfsEntry(dir, "probe", "check", "read").await<JsAny?>()!!
                check(fileLength(file) == 3.0)
              } finally {
                opfsEntry(dir, "probe", "check", "delete").await<JsAny?>()
              }
              dir
            } else {
              val opened = idbOpen("$ns:$account:blobs", false).await<JsAny?>()!!
              db = opened
              val chunks = JsArray<Int8Array>()
              chunks[0] = Int8Array(3)
              idbAction(opened, "probe", "", chunks).await<JsAny?>()
              opened
            }
          attempts.add(BlobAttempt(backend, true, start.elapsedNow().inWholeMilliseconds))
          val info = BlobStoreInfo(name, backend, true, attempts.toList())
          val store = WebBlobs(info, handle) { destroy(name) }
          connections[account] = store
          return@withLock store
        } catch (error: Throwable) {
          db?.let { closeIdb(it) }
          if (error is CancellationException) throw error
          attempts.add(BlobAttempt(backend, false, start.elapsedNow().inWholeMilliseconds, error.message))
        }
      }
      throw LocalBlobError(BlobErrorCode.Unavailable, "No writable browser blob backend: $attempts")
    }

  override suspend fun destroy(name: String) {
    gate.withLock {
      val account = blobStorageKey(name)
      connections.remove(account)?.close()
      storageOperation {
        if (BlobBackend.Opfs in backends) clearOpfs(ns, account).await<JsAny?>()
        if (BlobBackend.IndexedDb in backends) idbOpen("$ns:$account:blobs", true).await<JsAny?>()
      }
    }
  }
}

private class WebBlobs(
  override val info: BlobStoreInfo,
  private val handle: JsAny,
  private val remove: suspend () -> Unit,
) : LocalBlobStore {
  private var closed = false
  private val gate = Mutex()
  private val opfs = info.backend == BlobBackend.Opfs

  private fun ensureOpen() {
    if (closed) throw LocalBlobError(BlobErrorCode.Closed, "Blob store is closed")
  }

  private suspend fun entry(
    key: String,
    action: String,
  ): JsAny? {
    val file = blobStorageKey(key, true)
    return if (opfs) {
      opfsEntry(
        handle,
        shardFor(file),
        file,
        action,
      ).await<JsAny?>()
    } else {
      idbAction(handle, action, key, null).await<JsAny?>()
    }
  }

  private suspend fun <T> useStore(block: suspend () -> T): T =
    gate.withLock {
      ensureOpen()
      storageOperation(block)
    }

  override suspend fun put(
    key: String,
    chunks: Flow<ByteArray>,
  ): Long =
    useStore {
      blobStorageKey(key, true)
      val existed = opfs && entry(key, "get") != null
      val writer = if (opfs) entry(key, "write")!! else null
      val parts = JsArray<Int8Array>()
      var size = 0L
      try {
        chunks.collect { chunk ->
          val bytes = Int8Array(chunk.size)
          for (i in chunk.indices) bytes[i] = chunk[i]
          if (writer == null) parts[parts.length] = bytes else writeBytes(writer, bytes).await<JsAny?>()
          size += chunk.size
        }
        if (writer == null) idbAction(handle, "put", key, parts).await<JsAny?>() else finishWriter(writer).await<JsAny?>()
        size
      } catch (error: Throwable) {
        if (writer != null) {
          withContext(NonCancellable) {
            abortWriter(writer).await<JsAny?>()
            if (!existed) entry(key, "delete")
          }
        }
        throw error
      }
    }

  private fun slices(file: JsAny) =
    flow {
      var offset = 0.0
      val length = fileLength(file)
      while (offset < length) {
        ensureOpen()
        val bytes = storageOperation { readSlice(file, offset).await<Int8Array>() }
        check(bytes.length > 0)
        emit(ByteArray(bytes.length) { bytes[it] })
        offset += bytes.length
      }
    }

  override suspend fun stream(key: String): Flow<ByteArray>? = useStore { entry(key, "get")?.let { slices(it) } }

  override suspend fun get(key: String): ByteArray? =
    useStore {
      val file = entry(key, "get") ?: return@useStore null
      val size = fileLength(file)
      if (size > Int.MAX_VALUE) throw LocalBlobError(BlobErrorCode.Invalid, "Use the streaming API for large files")
      val result = ByteArray(size.toInt())
      var position = 0
      slices(file).collect {
        it.copyInto(result, position)
        position += it.size
      }
      result
    }

  override suspend fun has(key: String) = useStore { entry(key, "get") != null }

  override suspend fun delete(key: String) = useStore { entry(key, "delete") != null }

  override suspend fun usage() =
    useStore {
      val values =
        if (opfs) {
          opfsUsage(
            handle,
          ).await<JsArray<JsNumber>>()
        } else {
          idbAction(handle, "usage", "", null).await<JsAny?>()!!.unsafeCast<JsArray<JsNumber>>()
        }
      BlobUsage(values[0]!!.toDouble().toLong(), values[1]!!.toDouble().toLong())
    }

  override suspend fun close() {
    gate.withLock {
      if (!closed && !opfs) closeIdb(handle)
      closed = true
    }
  }

  override suspend fun destroy() {
    ensureOpen()
    remove()
  }
}
