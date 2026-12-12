@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

import kotlinx.browser.document
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.w3c.dom.Element
import org.w3c.files.File
import org.w3c.files.FilePropertyBag
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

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

  @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
  @Test
  fun browserDropPreservesBytesAndDetachesAfterCollection() =
    runTest {
      val surface = document.createElement("section")
      val result = async { webFileDrops(surface).first() }
      runCurrent()
      assertFalse(dispatchDrag(surface, "dragover"))
      assertFalse(dispatchDrag(surface, "drop"))
      val file = result.await().single()
      assertEquals("new.txt", file.name)
      assertContentEquals("λ".encodeToByteArray(), file.bytes(2))
      assertTrue(dispatchDrag(surface, "dragover"))
      assertTrue(dispatchDrag(surface, "drop"))
    }
}

private fun dispatchDrag(
  surface: Element,
  kind: String,
): Boolean =
  js(
    """(()=>{
 const dataTransfer=new DataTransfer()
 dataTransfer.items.add(new File(['λ'],'new.txt',{type:'text/plain'}))
 return surface.dispatchEvent(new DragEvent(kind,{dataTransfer,cancelable:true}))
})()""",
  )
