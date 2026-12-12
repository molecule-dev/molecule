package dev.molecule
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class StorageCodecTest {
  @Test fun stringCodecReadsLegacyValuesVerbatimAndWritesStrings() {
    val codec = stringCodec("setting")
    for (raw in listOf("true", "123", "0001", "null", "[1]", "text", "{\"a\":2}")) {
      assertEquals(JsonPrimitive(raw), codec.decode(raw))
      assertEquals(JsonPrimitive(raw), codec.decode(codec.encode(JsonPrimitive(raw))))
    }
    assertEquals("\"true\"", codec.encode(JsonPrimitive(true)))
    assertEquals("\"null\"", codec.encode(JsonNull))
    assertEquals(JsonPrimitive("x"), codec.decode("\"x\""))
  }

  @Test fun jsonStorageSelectsFirstCodecUsingLogicalKeysAndIsolatesNamespaces() {
    val raw = MemoryStorage()
    val warnings = mutableListOf<Exception>()
    val store =
      JsonStorage(
        raw,
        "test.",
        listOf(
          stringCodec {
            it.startsWith("id")
          },
          StorageCodec({ it == "id" }, { error("shadowed") }, { error("shadowed") }),
        ),
        onError = { warnings.add(it) },
      )
    val item = JsonObject(mapOf("number" to JsonPrimitive(2)))
    raw.put("other", "keep")
    raw.put("test.bad", "{")
    assertNull(store.get("bad"))
    assertEquals(1, warnings.size)
    store.setMany(mapOf("id" to JsonPrimitive(42), "item" to item, "nil" to JsonNull))
    assertEquals("\"42\"", raw.get("test.id"))
    assertEquals(
      mapOf("id" to JsonPrimitive("42"), "item" to item, "nil" to JsonNull, "absent" to null),
      store.getMany(listOf("id", "item", "nil", "absent")),
    )
    store.removeMany(listOf("bad", "item"))
    assertEquals(setOf("id", "nil"), store.keys().toSet())
    store.clear()
    assertEquals(listOf("other"), raw.keys())
  }
}
