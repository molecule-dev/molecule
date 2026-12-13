package dev.molecule
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WebBlobsTest {
  @Test fun bondedProviderIsScopedToItsAccountAndSupersedesOldHandles() =
    runTest {
      val registry = Registry()
      registry.bond(localBlobProviderKey, WebBlobProvider("molecule_registry_test"))
      val provider = registry.getProvider(localBlobProviderKey)
      val first = provider.open("user")
      try {
        first.put("notes", byteArrayOf(42))
        val replacement = provider.open("user")
        assertFailsWith<LocalBlobError> { first.has("notes") }
        assertContentEquals(byteArrayOf(42), replacement.get("notes"))
        assertFalse(provider.open("USER").has("notes"))
      } finally {
        provider.destroy("user")
        provider.destroy("USER")
      }
    }

  @Test fun originPrivateFilesSurviveReopenAndAbortIncompleteWrites() = runTest { verify(BlobBackend.Opfs) }

  @Test fun indexedDbSurvivesReopenAndAbortsIncompleteWrites() = runTest { verify(BlobBackend.IndexedDb) }

  private suspend fun verify(backend: BlobBackend) {
    val provider = WebBlobProvider("molecule_blob_test", listOf(backend))
    val name = "Album-λ"
    val key = "A/../B"
    val data = ByteArray(70000) { (it * 3).toByte() }
    provider.destroy(name)
    provider.destroy("other")
    try {
      val store = provider.open(name)
      assertEquals(backend, store.info.backend)
      assertTrue(store.info.persistent)
      assertTrue(
        store.info.attempts
          .single()
          .ok,
      )
      assertNull(store.get(key))
      assertNull(store.stream(key))
      assertFailsWith<LocalBlobError> {
        store.put(
          key,
          flow {
            emit(byteArrayOf(9))
            error("Interrupted first write")
          },
        )
      }
      assertNull(store.get(key))
      assertFalse(store.delete(key))
      assertEquals(70000L, store.put(key, flowOf(data.copyOfRange(0, 40000), data.copyOfRange(40000, data.size))))
      assertEquals(BlobUsage(1, 70000), store.usage())
      assertFailsWith<LocalBlobError> {
        store.put(
          key,
          flow {
            emit(byteArrayOf(9))
            error("Interrupted producer")
          },
        )
      }
      assertContentEquals(data, store.get(key))
      assertTrue(store.has(key))
      assertFalse(provider.open("other").has(key))
      store.close()
      assertEquals(BlobErrorCode.Closed, assertFailsWith<LocalBlobError> { store.has(key) }.code)
      val next = provider.open(name)
      val chunks = next.stream(key)!!.toList()
      assertEquals(listOf(65536, 4464), chunks.map { it.size })
      assertContentEquals(data, chunks[0] + chunks[1])
      assertEquals(0L, next.put(key, byteArrayOf()))
      assertEquals(BlobUsage(1, 0), next.usage())
      assertContentEquals(byteArrayOf(), next.get(key))
      assertTrue(next.delete(key))
      assertEquals(BlobUsage(0, 0), next.usage())
      next.put(key, byteArrayOf(1))
      next.destroy()
      assertFalse(provider.open(name).has(key))
    } finally {
      provider.destroy(name)
      provider.destroy("other")
    }
  }
}
