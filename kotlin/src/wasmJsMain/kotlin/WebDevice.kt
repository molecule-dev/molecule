@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

import kotlinx.browser.window
import kotlinx.coroutines.await
import org.khronos.webgl.Int8Array
import org.khronos.webgl.set
import org.w3c.dom.Audio
import org.w3c.dom.url.URL
import org.w3c.files.Blob

object WebClipboard : Clipboard {
  override suspend fun write(value: String) {
    window.navigator.clipboard
      .writeText(value)
      .await<JsAny?>()
  }

  override suspend fun read(): String =
    window.navigator.clipboard
      .readText()
      .await<JsString>()
      .toString()
}

object WebAudio : AudioProvider {
  override fun open(bytes: ByteArray): AudioPlayer {
    require(bytes.isNotEmpty())
    val data = Int8Array(bytes.size)
    bytes.forEachIndexed { index, byte -> data[index] = byte }
    val url = URL.createObjectURL(Blob(arrayOf<JsAny?>(data).toJsArray()))
    val audio = Audio(url)
    return object : AudioPlayer {
      private var closed = false
      override val positionMs get() = (audio.currentTime * 1000).toLong()
      override val durationMs get() = if (audio.duration.isFinite()) (audio.duration * 1000).toLong() else 0L

      override suspend fun play() {
        check(!closed)
        audio.play().await<JsAny?>()
      }

      override fun pause() {
        audio.pause()
      }

      override fun seek(positionMs: Long) {
        check(!closed)
        audio.currentTime = positionMs.coerceIn(0, durationMs) / 1000.0
      }

      override fun volume(level: Float) {
        require(level in 0f..1f)
        audio.volume = level.toDouble()
      }

      override fun close() {
        if (!closed) {
          closed = true
          audio.pause()
          audio.removeAttribute("src")
          audio.load()
          URL.revokeObjectURL(url)
        }
      }
    }
  }
}
