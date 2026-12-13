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

  @Test fun callerSkipsRuntimeAndMoleculeFramesAcrossPlatforms() {
    val stack = """Error
 at dev.molecule.Registry.bond(Registry.kt:19)
 at kotlin.collections.List.get(List.kt:5)
 at sample.app.Setup.install(Setup.kt:42)
 at sample.app.Main.start(Main.kt:10)"""
    assertEquals("Setup.kt:42", firstCallerOutsideMolecule(stack))
    val browser = """Error
 at bond (http://localhost/node_modules/@molecule/app-bond/bond.js:33:1)
 at configure (file:///app/packages/app/core/auth/provider.ts:8:5)
 at render (http://localhost/@fs/workspace/client/src/App.ts:18:23)"""
    assertEquals("/workspace/client/src/App.ts:18:23", firstCallerOutsideMolecule(browser))
    assertNull(firstCallerOutsideMolecule(null))
    assertNull(firstCallerOutsideMolecule("at dev.molecule.Registry.get(Registry.kt:6)"))
  }

  @Test fun namedAndSingletonLookupsHaveIndependentLifetimes() {
    val registry = Registry()
    val key = Key<String>("display")
    registry.bond(key, "default")
    registry.bond(key, "alternate", "compact")
    val snapshot = registry.getAll(key)
    registry.bond(key, "changed", "compact")
    assertEquals("alternate", snapshot.getValue("compact"))
    assertEquals("changed", registry.getProvider(key, "compact"))
    registry.unbond(key, "compact")
    assertEquals("default", registry.getProvider(key))
    val error = assertFailsWith<IllegalStateException> { registry.getProvider(key, "compact") }
    assertTrue("display:compact" in error.message.orEmpty())
    registry.reset()
    assertFalse(registry.isBonded(key))
  }
}
