package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PreferencesTest {
  @Test fun batchStorageOperationsPreserveMissingKeysAndClear() {
    val store = MemoryStorage()
    store.setMany(mapOf("a" to "quoted", "b" to "42"))
    assertEquals(mapOf("a" to "quoted", "c" to null), store.getMany(listOf("a", "c")))
    store.removeMany(listOf("b", "unknown"))
    assertEquals(listOf("a"), store.keys())
    store.clear()
    assertTrue(store.keys().isEmpty())
  }

  @Test fun typedPreferencesHydrateRefreshRebindAndIsolateListeners() {
    val first = MemoryStorage()
    val second = MemoryStorage()
    first.put("counter", "1")
    second.put("counter", "8")
    val errors = mutableListOf<Exception>()
    var storage = first
    val prefs = PreferenceStore({ errors.add(it) }) { storage }
    val counter = Preference("counter", Int::toString, String::toInt)
    val seen = mutableListOf<Int?>()
    val stop = prefs.subscribe(counter) { seen.add(it) }
    val detach = prefs.subscribe(counter) { error("observer failed") }
    prefs.hydrate(listOf("counter"))
    assertEquals(1, prefs.get(counter))
    assertEquals(1, errors.size)
    detach()
    first.put("counter", "2")
    assertEquals(1, prefs.get(counter))
    prefs.refresh()
    assertEquals(2, prefs.get(counter))
    prefs.set(counter, 3)
    assertEquals("3", first.get("counter"))
    storage = second
    assertEquals(8, prefs.get(counter))
    prefs.remove("counter")
    assertNull(second.get("counter"))
    assertEquals("3", first.get("counter"))
    stop()
    prefs.set(counter, 4)
    assertEquals(listOf(1, 2, 3, 8, null), seen)
    val text = stringPreference("label")
    prefs.set(text, "null")
    assertEquals("null", prefs.get(text))
  }
}
