@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

class LoggingTest {
  @Test fun credentialsAreStrippedFromNestedFieldsHeadersAndEncodedLinks() {
    val text = "https://u:hidden@host.test/?%74oken=hidden&count=7#accessToken=hidden\nSet-Cookie: hidden\nAuthorization: Bearer hidden"
    val data =
      JsonObject(
        mapOf(
          "rows" to
            JsonArray(
              listOf(
                JsonObject(
                  mapOf(
                    "clientSecret" to JsonPrimitive("hidden"),
                    "statusCode" to JsonPrimitive(404),
                    "api_key" to JsonPrimitive("hidden"),
                  ),
                ),
              ),
            ),
          "location" to JsonPrimitive(text),
        ),
      )
    val safe = redactLogData(data).toString()
    assertFalse(safe.contains("hidden"))
    assertTrue(safe.contains("count=7"))
    assertTrue(safe.contains("404"))
    assertTrue(safe.contains("[REDACTED]"))
  }

  @Test fun childLoggersFilterLevelsAndFanOutWithoutLeakingOrMutatingTheSource() {
    val lines = mutableListOf<String>()
    val provider = LogProvider { lines.add(it) }
    val root = provider.getLogger("ui")
    assertSame(root, provider.getLogger("ui"))
    val rows = mutableListOf<LogEntry>()
    provider.addTransport { error("unavailable") }
    val stop = provider.addTransport { rows.add(it) }
    val fields = JsonObject(mapOf("password" to JsonPrimitive("hidden")))
    val logger = root.child("nav", fields)
    logger.debug("ignored")
    logger.warn("Bearer hidden")
    assertEquals(1, rows.size)
    assertEquals("ui:nav", rows.single().logger)
    assertFalse(lines.single().contains("hidden"))
    assertEquals(JsonPrimitive("hidden"), fields["password"])
    assertEquals(JsonPrimitive("[REDACTED]"), rows.single().context["password"])
    provider.level = LogLevel.Error
    logger.warn("ignored")
    provider.enabled = false
    logger.error("ignored")
    provider.enabled = true
    stop()
    logger.error("reported")
    assertEquals(2, lines.size)
    assertEquals(1, rows.size)
  }

  @Test fun remoteBatchesSnapshotBeforeMutationAndDrainBySizeOrDeadline() =
    runTest {
      val sent = mutableListOf<List<LogEntry>>()
      val buffer = BufferedLogTransport(this, batchSize = 2, intervalMs = 100) { sent.add(it) }
      val source = mutableMapOf("role" to JsonPrimitive("reader"))
      buffer.write(LogEntry(LogLevel.Debug, "skip"))
      buffer.write(LogEntry(LogLevel.Warn, "one", context = JsonObject(source)))
      source["role"] = JsonPrimitive("changed")
      buffer.write(LogEntry(LogLevel.Error, "two"))
      runCurrent()
      assertEquals(listOf("one", "two"), sent.single().map { it.message })
      assertEquals(JsonPrimitive("reader"), sent.single().first().context["role"])
      buffer.write(LogEntry(LogLevel.Warn, "three"))
      advanceTimeBy(99)
      assertEquals(1, sent.size)
      advanceTimeBy(2)
      assertEquals("three", sent.last().single().message)
    }
}
