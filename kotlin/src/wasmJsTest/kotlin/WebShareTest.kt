@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse

class WebShareTest {
  @Test fun shareUsesActualBrowserFileBytesAndRejectsUnsupportedContent() =
    runTest {
      val provider = browserShare()
      assertEquals(shareAvailable(), provider.capabilities.supported)
      val bytes = "λ🍎".encodeToByteArray()
      val file = webFile(browserAttachment(ShareAttachment("sample.txt", "text/plain", bytes)))
      assertEquals("sample.txt", file.name)
      assertEquals("text/plain", file.type)
      assertContentEquals(bytes, file.bytes(6))
      assertFalse(provider.canShareContent(ShareOptions()))
      assertFalse(provider.canShareContent(ShareOptions(url = "javascript:alert(1)")))
    }
}

@JsFun("()=>typeof navigator.share==='function'")
private external fun shareAvailable(): Boolean
