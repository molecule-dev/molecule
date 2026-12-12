package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

class StateSelectionTest {
  @Test fun shallowDraftCopiesPreserveNestedIdentityAndObjectIsNumbers() {
    val child = mutableListOf("x")
    val source = mapOf("items" to child, "value" to Double.NaN, "other" to null)
    val copy = produce(source) { put("value", Double.NaN) }
    assertTrue(shallowEqual(source, copy))
    assertSame(child, copy["items"])
    assertFalse(shallowEqual(source, produce(source) { put("items", mutableListOf("x")) }))
    assertFalse(
      shallowEqual(
        source,
        produce(source) {
          remove("other")
          put("another", null)
        },
      ),
    )
    assertFalse(shallowEqual(mapOf("x" to -0.0), mapOf("x" to 0.0)))
    assertEquals(3, source.size)
  }

  @Test fun patchesRunThroughMiddlewareAndSelectorsSkipUnrelatedWrites() {
    for (provider in listOf(FlowStateProvider, ComposeStateProvider)) {
      val log = mutableListOf<Int>()
      val config =
        StoreConfig(
          mapOf("x" to 1, "y" to 2),
          "counter",
          listOf(loggerMiddleware { _, next -> log.add(next.getValue("x")) }),
        )
      val store = provider.configuredStore(config)
      assertEquals("counter", store.name)
      val changes = mutableListOf<Pair<Int, Int>>()
      val cancel = store.subscribeTo({ it.getValue("x") }) { value, old -> changes.add(old to value) }
      store.setState(mapOf("y" to 4))
      store.setState { mapOf("x" to it.getValue("x") + 3) }
      cancel()
      store.setState(mapOf("x" to 9))
      assertEquals(listOf(1 to 4), changes)
      assertEquals(listOf(1, 4, 9), log)
      assertEquals(mapOf("x" to 9, "y" to 4), store.value)
    }
  }
}
