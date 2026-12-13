package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ProvidersTest {
  @Test
  fun bothStateProvidersSupportSubscriptionsAndCleanup() {
    for (name in listOf("@molecule/app-state-flow", "@molecule/app-state-compose")) {
      val store = stateFactory(name).createStore(2)
      val changes = mutableListOf<Pair<Int, Int>>()
      val cancel = store.subscribe { current, old -> changes.add(old to current) }
      store.update { it * 2 }
      store.value = 4
      cancel()
      store.value = 8
      store.subscribe { current, old -> changes.add(old to current) }
      store.destroy()
      store.value = 12
      assertEquals(12, store.value)
      assertEquals(listOf(2 to 4), changes)
    }
  }

  @Test
  fun storageIsIsolatedUnlessThePersistentBackingIsSelected() {
    val persistent = MemoryStorage()
    persistent.put("session", "first")
    val ephemeral = storage(persistent, "@molecule/app-storage-memory")
    assertNull(ephemeral.get("session"))
    ephemeral.put("session", "second")
    assertEquals("second", ephemeral.get("session"))
    ephemeral.remove("session")
    assertNull(ephemeral.get("session"))
    val shared = storage(persistent, "@molecule/app-storage-preferences")
    assertSame(persistent, shared)
    assertEquals("first", shared.get("session"))
  }

  @Test
  fun providerSelectionsAreValidated() {
    assertTrue(isGlass("@molecule/app-theme-glass"))
    assertFalse(isGlass("@molecule/app-theme-material"))
    assertFailsWith<IllegalStateException> { isGlass("custom") }
    assertFailsWith<IllegalStateException> { storage(MemoryStorage(), "custom") }
    assertFailsWith<IllegalStateException> { stateFactory("custom") }
  }

  @Test
  fun scaffoldSelectionsResolveToTheRequestedProviders() {
    assertSame(if (STATE_PROVIDER == "@molecule/app-state-flow") FlowStateProvider else ComposeStateProvider, stateFactory())
    assertEquals(THEME_PROVIDER == "@molecule/app-theme-glass", isGlass())
    val persistent = MemoryStorage()
    assertEquals(STORAGE_PROVIDER == "@molecule/app-storage-preferences", storage(persistent) === persistent)
  }
}
