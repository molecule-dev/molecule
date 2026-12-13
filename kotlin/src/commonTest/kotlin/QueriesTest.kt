@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class QueriesTest {
  @Test fun canonicalKeysShareFetchAndExpireUsingExactSegments() =
    runTest {
      val key = QueryKey<Int>(listOf(JsonPrimitive("a"), Json.parseToJsonElement("""{"z":2,"a":{"b":1,"a":0}}""")))
      assertEquals("""["a",{"a":{"a":0,"b":1},"z":2}]""", key.hash)
      val client = MemoryQueryClient(this, QueryConfig(10, 30)) { testScheduler.currentTime }
      var calls = 0
      val options = QueryOptions(key) { ++calls }
      val a = async { client.fetch(options) }
      val b = async { client.fetch(options) }
      assertEquals(1, a.await())
      assertEquals(1, b.await())
      client.invalidate(QueryKey<Int>("ab"))
      assertEquals(1, client.fetch(options))
      client.invalidate(QueryKey<Int>("a"))
      assertEquals(2, client.fetch(options))
      advanceTimeBy(10)
      assertEquals(3, client.fetch(options))
      advanceTimeBy(31)
      assertNull(client.get(key))
    }

  @Test fun unsubscribingAbortsUnwatchedRequestsAndExplicitFetchKeepsDemand() =
    runTest {
      val client = MemoryQueries.createClient(this)
      val key = QueryKey<String>("a")
      var cancelled = false
      val watched =
        QueryOptions(key) {
          try {
            awaitCancellation()
          } finally {
            cancelled = true
          }
        }
      val observed = mutableListOf<QueryStatus>()
      val stop = client.subscribe(watched) { observed.add(it.status) }
      runCurrent()
      stop()
      runCurrent()
      assertTrue(cancelled)
      assertEquals(listOf(QueryStatus.Idle, QueryStatus.Loading), observed)
      assertEquals(QueryStatus.Idle, client.state(key).status)
      val gate = CompletableDeferred<String>()
      val options = QueryOptions(key, normalize = { it.trim() }) { gate.await() }
      val detach = client.subscribe(options) {}
      val pending = async { client.fetch(options) }
      runCurrent()
      detach()
      client.set(key, " replacement ")
      gate.complete(" original ")
      assertEquals("original", pending.await())
      assertEquals("replacement", client.get(key))
      client.clear()
    }

  @Test fun clearCancelsSupersededWorkAndFailedPrefetchRemainsObservable() =
    runTest {
      val client = MemoryQueries.createClient(this)
      val key = QueryKey<Int>("a")
      val task = async { client.fetch(QueryOptions(key) { awaitCancellation() }) }
      runCurrent()
      client.set(key, 5)
      client.clear()
      assertFailsWith<CancellationException> { task.await() }
      assertNull(client.get(key))
      client.prefetch(QueryOptions(key) { error("offline") })
      runCurrent()
      assertEquals(QueryStatus.Error, client.state(key).status)
      assertEquals("offline", client.state(key).error?.message)
      assertFalse(client.state(key).fetching)
      assertEquals(9, client.fetch(QueryOptions(key) { 9 }))
      client.clear()
    }

  @Test fun disabledObserverSkipsNetworkAndRetainsDocumentUntilLastListenerLeaves() =
    runTest {
      val client = MemoryQueries.createClient(this, QueryConfig(gcMs = 5))
      val key = QueryKey<Int>("value")
      val states = mutableListOf<Int?>()
      val stop = client.subscribe(QueryOptions(key, enabled = false) { error("disabled") }) { states.add(it.data) }
      client.set(key, 42)
      advanceTimeBy(10)
      assertEquals(42, client.get(key))
      assertEquals(listOf<Int?>(null, 42), states.toList())
      stop()
      advanceTimeBy(6)
      assertNull(client.get(key))
      assertFalse(shouldPrefetch(true, "4g"))
      assertFalse(shouldPrefetch(false, "slow-2g"))
      assertTrue(shouldPrefetch(false, null))
    }
}
