package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RegistryTest {
  @Test
  fun overrideAndRemovalKeepDefaultAndNamedSlotsSeparate() {
    val registry = Registry()
    val key = Key<String>("renderer")
    registry.bond(key, "one")
    registry.bond(key, "two")
    registry.bond(key, "empty", "")
    registry.bond(key, "three", "third")
    assertEquals("two", registry.getProvider(key))
    assertEquals(mapOf("" to "empty", "third" to "three"), registry.getAll(key))
    registry.bond(key, null)
    assertNull(registry.get(key))
    assertTrue(registry.isBonded(key, ""))
    assertTrue(registry.unbond(key, "third"))
    assertFalse(registry.unbond(key, "third"))
    registry.unbondAll(key)
    assertTrue(registry.getAll(key).isEmpty())
  }

  @Test
  fun strictConflictsAndDiagnosticHistorySurviveUnbondUntilReset() {
    val messages = mutableListOf<String>()
    val registry = Registry { messages.add(it) }
    val key = Key<Int>("count")

    fun missing() = assertFailsWith<IllegalStateException> { registry.getProvider(key) }.message.orEmpty()
    assertTrue("before setup" in missing())
    registry.configure(strict = true, verbose = true)
    registry.bond(key, 0)
    registry.bond(key, 1, "other")
    assertFailsWith<IllegalStateException> { registry.bond(key, 2) }
    assertFailsWith<IllegalStateException> { registry.bond(key, 2, "other") }
    assertEquals(0, registry.getProvider(key))
    registry.unbondAll(key)
    assertTrue("already bonded" in missing())
    registry.reset()
    assertTrue("before setup" in missing())
    assertEquals(4, messages.size)
    registry.configure(verbose = false)
    registry.bond(key, 4)
    assertEquals(4, messages.size)
    assertFailsWith<IllegalStateException> { registry.setProvider(key, 5) }
  }
}
