@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

import kotlinx.browser.window
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class WebStorageTest {
  @Test fun clearLeavesUnrelatedSameOriginStorageAlone() {
    val store = window.localStorage
    val other = "unrelated.setting"
    store.setItem(other, "keep")
    try {
      WebStorage.put("example", "value")
      assertEquals("value", WebStorage.get("example"))
      assertEquals("value", store.getItem("dev.molecule.example"))
      WebStorage.clear()
      assertNull(WebStorage.get("example"))
      assertEquals("keep", store.getItem(other))
    } finally {
      store.removeItem(other)
    }
  }
}
