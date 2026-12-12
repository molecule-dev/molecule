@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

import kotlinx.coroutines.test.runTest
import org.w3c.files.File
import org.w3c.files.FilePropertyBag
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class WebFilePickerTest {
  @Test fun browserFileReaderPreservesUtf8AndByteLimits() =
    runTest {
      val content = "λ中文🍎"
      val source = File(arrayOf<JsAny?>(content.toJsString()).toJsArray(), "sample.txt", FilePropertyBag(type = "text/plain"))
      val file = webFile(source)
      val expected = content.encodeToByteArray()
      assertEquals("sample.txt", file.name)
      assertEquals("text/plain", file.type)
      assertEquals(expected.size.toLong(), file.size)
      assertFailsWith<IllegalArgumentException> { file.bytes(expected.size - 1) }
      assertContentEquals(expected, file.bytes(expected.size))
    }
}
