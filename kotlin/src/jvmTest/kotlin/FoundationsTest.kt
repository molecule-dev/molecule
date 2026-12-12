package dev.molecule

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes

class FoundationsTest {
  @Test
  fun concurrentReadsShareWorkAndInvalidationRejectsStaleWrites() =
    runBlocking {
      val cache = QueryCache<String, Int>(this, 1.minutes)
      val old = CompletableDeferred<Int>()
      val first = async { cache.query("key") { old.await() } }
      val second = async { cache.query("key") { error("duplicate request") } }
      yield()
      cache.invalidate("key")
      assertEquals(2, cache.query("key") { 2 })
      old.complete(1)
      assertEquals(1, first.await())
      assertEquals(1, second.await())
      assertEquals(2, cache.query("key") { error("late completion replaced data") })
    }

  @Test
  fun formValidatesTouchedFieldsBeforeSubmissionAndResets() {
    val form = Form(mapOf("email" to ""), mapOf("email" to listOf(Rules.required, Rules.email)))
    assertTrue(form.errors().isEmpty())
    assertEquals("validation.required", form.errors(true)["email"])
    form.edit("email", "invalid")
    assertEquals("validation.email", form.errors()["email"])
    form.edit("email", "name@example.test")
    assertTrue(form.errors().isEmpty())
    assertTrue(form.dirty)
    form.reset()
    assertFalse(form.dirty)
    assertTrue(form.errors().isEmpty())
  }

  @Test
  fun notificationsReplaceByIdAndTrackReadState() {
    val center = NotificationCenter()
    center.publish(Notice("1", "first"))
    center.publish(Notice("1", "updated"))
    assertEquals(
      "updated",
      center.notices.value
        .single()
        .text,
    )
    assertEquals(1, center.unread)
    center.read("1")
    assertEquals(0, center.unread)
    center.dismiss("1")
    assertTrue(center.notices.value.isEmpty())
  }

  @Test
  fun namedBondsAndDefaultOverridesAreIndependent() {
    val registry = Registry()
    val key = Key<Storage>("settings")
    registry.bond(key, MemoryStorage(), "session")
    registry.bond(key, MemoryStorage())
    registry.getProvider(key).put("theme", "dark")
    registry.getProvider(key, "session").put("theme", "light")
    registry.setProvider(key, MemoryStorage())
    assertNull(registry.getProvider(key).get("theme"))
    assertEquals("light", registry.getProvider(key, "session").get("theme"))
  }

  @Test
  fun flagsPersistAndTelemetryFiltersPrivateAttributes() {
    val storage = MemoryStorage()
    val flags = FeatureFlags(mapOf("search" to true), storage)
    flags.override("search", false)
    assertFalse(FeatureFlags(emptyMap(), storage).enabled("search"))
    flags.override("search", null)
    assertTrue(flags.enabled("search"))
    val events = mutableListOf<Event>()
    val telemetry = Telemetry({ events.add(it) }, setOf("page"))
    telemetry.track("view", mapOf("email" to "private", "page" to "home"))
    telemetry.report(IllegalStateException("private"))
    assertEquals(mapOf("page" to "home"), events.first().attributes)
    assertFalse("private" in events.toString())
  }
}
