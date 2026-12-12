package dev.molecule

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class StateToolsTest {
  @Test fun bothProvidersPersistLogCombineAndDetach() {
    for (provider in listOf(FlowStateProvider, ComposeStateProvider)) {
      val errors = mutableListOf<Exception>()
      val memory = MemoryStorage()
      memory.put("count", "17")
      val logged = mutableListOf<Pair<Int, Int>>()
      val store =
        provider.store(
          0,
          loggerMiddleware {
            prev,
            next,
            ->
            logged.add(prev to next)
          },
          persistMiddleware("count", memory, Int::toString, String::toInt) { errors.add(it) },
        )
      assertEquals(17, store.value)
      store.update { it + 1 }
      assertEquals(listOf(17 to 18), logged)
      assertEquals("18", memory.get("count"))
      val flag = provider.createStore(2)
      val joined = provider.combineStores(mapOf("count" to store, "flag" to flag))
      val values = mutableListOf<Int?>()
      joined.subscribe { current, _ -> values.add(current["count"]) }
      joined.value = mapOf("count" to 4, "missing" to 3)
      assertEquals(mapOf("count" to 4, "flag" to 2), joined.value)
      assertEquals("4", memory.get("count"))
      joined.destroy()
      store.value = 5
      assertEquals(listOf<Int?>(4), values)
      assertTrue(errors.isEmpty())
      memory.put("count", "broken")
      val restored = provider.store(1, persistMiddleware("count", memory, Int::toString, String::toInt) { errors.add(it) })
      assertEquals(1, restored.value)
      assertEquals(1, errors.size)
    }
  }

  @Test fun asyncExecutionReportsFailureWithoutReplacingData() =
    runBlocking {
      val actions = AsyncActions(FlowStateProvider, 42)
      assertFailsWith<IllegalStateException> {
        actions.execute {
          assertTrue(actions.state.value.loading)
          error("offline")
        }
      }
      assertFalse(actions.state.value.loading)
      assertEquals(
        "offline",
        actions.state.value.error
          ?.message,
      )
      assertEquals(17, actions.execute { 17 })
      assertNull(actions.state.value.error)
      assertEquals(42, actions.state.value.data)
      actions.setData(7)
      actions.reset()
      assertEquals(AsyncState(42), actions.state.value)
    }

  @Test fun optimisticCommitsCoalesceIgnoreStaleFailuresAndKeepProgress() =
    runBlocking {
      val gate = CompletableDeferred<Unit>()
      val errors = mutableListOf<Int>()
      val sent = mutableListOf<Pair<Int, Int>>()
      val value =
        OptimisticValue(0, this, onError = { _, confirmed -> errors.add(confirmed) }) { next, previous, confirm ->
          sent.add(previous to next)
          when (next) {
            1 -> {
              gate.await()
              error("stale")
            }
            3 -> 4
            5 -> {
              confirm { it + 2 }
              error("partially applied")
            }
            else -> null
          }
        }
      value.set(1)
      value.set(2)
      value.update { it + 1 }
      assertEquals(3, value.state.value.value)
      assertTrue(value.state.value.pending)
      gate.complete(Unit)
      assertEquals(OptimisticState(4), value.settled())
      assertEquals(listOf(0 to 1, 0 to 3), sent)
      assertTrue(errors.isEmpty())
      value.set(5)
      val failed = value.settled()
      assertEquals(6, failed.value)
      assertEquals("partially applied", failed.error?.message)
      assertEquals(listOf(6), errors)
      value.sync(7)
      value.set(7)
      assertEquals(OptimisticState(7), value.state.value)
    }
}
