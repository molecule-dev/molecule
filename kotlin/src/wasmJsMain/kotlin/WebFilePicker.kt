@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

import kotlinx.browser.document
import kotlinx.coroutines.suspendCancellableCoroutine
import org.khronos.webgl.ArrayBuffer
import org.khronos.webgl.Int8Array
import org.khronos.webgl.get
import org.w3c.dom.HTMLInputElement
import org.w3c.files.File
import org.w3c.files.FileReader
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal fun webFile(file: File) =
  PickedFile(file.name, file.size.toDouble().toLong(), file.type) {
    suspendCancellableCoroutine { callback ->
      val reader = FileReader()
      reader.onload = {
        val bytes = Int8Array(reader.result as ArrayBuffer)
        if (callback.isActive) callback.resume(ByteArray(bytes.length) { bytes[it] })
      }
      reader.onerror = {
        if (callback.isActive) callback.resumeWithException(IllegalStateException("File read failed"))
      }
      callback.invokeOnCancellation { reader.abort() }
      reader.readAsArrayBuffer(file)
    }
  }

object WebPicker : FilePickerProvider {
  override suspend fun pickFiles(options: FilePickerOptions): List<PickedFile> =
    suspendCancellableCoroutine { callback ->
      val input = document.createElement("input") as HTMLInputElement
      input.type = "file"
      input.multiple = options.multiple
      input.accept = options.accept.takeUnless { it == "*" } ?: ""
      input.hidden = true
      document.body?.appendChild(input)

      fun finish(files: List<PickedFile>) {
        input.remove()
        if (callback.isActive) callback.resume(options.select(files))
      }
      input.addEventListener("change", {
        val files = input.files
        finish(if (files == null) emptyList() else List(files.length) { webFile(requireNotNull(files.item(it))) })
      })
      input.addEventListener("cancel", { finish(emptyList()) })
      callback.invokeOnCancellation { input.remove() }
      input.click()
    }
}
