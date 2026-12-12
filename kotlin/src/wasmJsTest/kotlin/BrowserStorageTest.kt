@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.browser.window
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

@JsFun(
  """(session,key,value,clear) => window.dispatchEvent(new StorageEvent('storage', {storageArea:session?sessionStorage:localStorage, key:clear?null:key,newValue:clear?null:value}))""",
)
private external fun emitStorage(
  session: Boolean,
  key: String,
  value: String,
  clear: Boolean,
)

class BrowserStorageTest {
  @Test fun localAndSessionStoresIsolateWritesAndFilterCrossDocumentEvents() {
    val local = browserStorage("test.", codecs = listOf(stringCodec("id")))
    val session = browserStorage("test.", session = true)
    val changes = mutableListOf<JsonElement?>()
    val unsubscribe = local.subscribe("id") { changes.add(it) }
    try {
      local.set("id", JsonPrimitive(12))
      session.set("id", JsonPrimitive(8))
      assertEquals("\"12\"", window.localStorage.getItem("test.id"))
      assertEquals(JsonPrimitive("12"), local.get("id"))
      assertEquals(JsonPrimitive(8), session.get("id"))
      emitStorage(true, "test.id", "10", false)
      emitStorage(false, "different.id", "11", false)
      emitStorage(false, "test.id", "13", false)
      emitStorage(false, "", "", true)
      unsubscribe()
      emitStorage(false, "test.id", "14", false)
      assertEquals(listOf<JsonElement?>(JsonPrimitive("13"), null), changes.toList())
      local.clear()
      assertNull(local.get("id"))
      assertEquals(JsonPrimitive(8), session.get("id"))
    } finally {
      unsubscribe()
      local.clear()
      session.clear()
    }
  }
}
