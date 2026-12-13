package dev.molecule

import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

data class ClipboardRawData(
  val type: String,
  val value: String,
)

data class ClipboardContent(
  val text: String? = null,
  val html: String? = null,
  val image: String? = null,
  val url: String? = null,
  val data: ClipboardRawData? = null,
)

data class ClipboardWriteOptions(
  val label: String? = null,
  val showConfirmation: Boolean = false,
)

data class ClipboardReadOptions(
  val preferredTypes: List<String>? = null,
)

data class ClipboardCapabilities(
  val supported: Boolean,
  val canRead: Boolean = supported,
  val canWrite: Boolean = supported,
  val canReadImage: Boolean = false,
  val canWriteImage: Boolean = false,
  val canReadHtml: Boolean = false,
  val availableTypes: List<String>? = null,
)

data class ClipboardChangeEvent(
  val hasContent: Boolean,
  val types: List<String>,
)

interface Clipboard {
  val capabilities: ClipboardCapabilities
    get() = ClipboardCapabilities(supported = true)

  suspend fun write(value: String)

  suspend fun read(): String?

  suspend fun writeText(text: String) = write(text)

  suspend fun readText(): String = read().orEmpty()

  suspend fun writeHtml(
    html: String,
    fallbackText: String? = null,
  ) = write(fallbackText ?: html.replace(Regex("<[^>]+>"), ""))

  suspend fun readHtml(): String? = null

  suspend fun writeImage(image: String): Unit = throw UnsupportedOperationException("Clipboard image writing is not supported")

  suspend fun readImage(): String? = null

  suspend fun writeContent(
    content: ClipboardContent,
    options: ClipboardWriteOptions = ClipboardWriteOptions(),
  ) {
    when {
      content.html != null -> writeHtml(content.html, content.text)
      content.image != null -> writeImage(content.image)
      content.text != null -> writeText(content.text)
      content.url != null -> writeText(content.url)
      content.data != null -> writeText(content.data.value)
    }
  }

  suspend fun readContent(options: ClipboardReadOptions = ClipboardReadOptions()): ClipboardContent {
    val preferred = options.preferredTypes
    val html = if (preferred == null || "text/html" in preferred) readHtml() else null
    val image = if (preferred == null || "image/png" in preferred || "image/jpeg" in preferred) readImage() else null
    val text = if (preferred == null || "text/plain" in preferred) read() else null
    return ClipboardContent(text = text, html = html, image = image)
  }

  suspend fun clear() = write("")

  suspend fun hasContent(): Boolean = !read().isNullOrEmpty()

  suspend fun getAvailableTypes(): List<String> = if (hasContent()) listOf("text/plain") else emptyList()

  fun onChange(listener: (ClipboardChangeEvent) -> Unit): () -> Unit = {}
}

class RichClipboard : Clipboard {
  private var current = ClipboardContent()
  private val listeners = LinkedHashSet<(ClipboardChangeEvent) -> Unit>()
  var lastWriteOptions: ClipboardWriteOptions? = null
    private set

  override val capabilities =
    ClipboardCapabilities(
      supported = true,
      canRead = true,
      canWrite = true,
      canReadImage = true,
      canWriteImage = true,
      canReadHtml = true,
      availableTypes = listOf("text/plain", "text/html", "image/png"),
    )

  override suspend fun write(value: String) {
    current = ClipboardContent(text = value)
    notifyChange()
  }

  override suspend fun read(): String? = current.text

  override suspend fun writeHtml(
    html: String,
    fallbackText: String?,
  ) {
    current = ClipboardContent(text = fallbackText ?: html.replace(Regex("<[^>]+>"), ""), html = html)
    notifyChange()
  }

  override suspend fun readHtml(): String? = current.html

  override suspend fun writeImage(image: String) {
    current = ClipboardContent(image = image)
    notifyChange()
  }

  override suspend fun readImage(): String? = current.image

  override suspend fun writeContent(
    content: ClipboardContent,
    options: ClipboardWriteOptions,
  ) {
    lastWriteOptions = options
    current = content
    notifyChange()
  }

  override suspend fun readContent(options: ClipboardReadOptions): ClipboardContent {
    val preferred = options.preferredTypes
    if (preferred == null) return current
    return ClipboardContent(
      text = if ("text/plain" in preferred) current.text else null,
      html = if ("text/html" in preferred) current.html else null,
      image = if (preferred.any { it.startsWith("image/") }) current.image else null,
      url = if ("text/uri-list" in preferred) current.url else null,
      data = current.data?.takeIf { it.type in preferred },
    )
  }

  override suspend fun clear() {
    current = ClipboardContent()
    notifyChange()
  }

  override suspend fun hasContent(): Boolean =
    !current.text.isNullOrEmpty() ||
      !current.html.isNullOrEmpty() ||
      !current.image.isNullOrEmpty() ||
      !current.url.isNullOrEmpty() ||
      current.data != null

  override suspend fun getAvailableTypes(): List<String> =
    buildList {
      if (!current.text.isNullOrEmpty()) add("text/plain")
      if (!current.html.isNullOrEmpty()) add("text/html")
      if (!current.image.isNullOrEmpty()) add("image/png")
      if (!current.url.isNullOrEmpty()) add("text/uri-list")
      current.data?.let { add(it.type) }
    }

  override fun onChange(listener: (ClipboardChangeEvent) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  private suspend fun notifyChange() {
    val event = ClipboardChangeEvent(hasContent(), getAvailableTypes())
    listeners.toList().forEach { it(event) }
  }
}

suspend fun Registry.copyTextWithFallback(
  text: String,
  fallback: (suspend (String) -> Boolean)? = null,
): Boolean {
  val provider = get(Device.clipboard)
  if (provider != null) {
    val wrote =
      try {
        provider.writeText(text)
        true
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        false
      }
    if (wrote) return true
  }
  return fallback?.let { fn ->
    try {
      fn(text)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      false
    }
  } ?: false
}

suspend fun Registry.isTextInClipboard(text: String): Boolean {
  val provider = get(Device.clipboard) ?: return false
  return try {
    provider.read() == text
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: Exception) {
    false
  }
}

interface AudioPlayer : AutoCloseable {
  val positionMs: Long
  val durationMs: Long

  suspend fun play()

  fun pause()

  fun seek(positionMs: Long)

  fun volume(level: Float)
}

fun interface AudioProvider {
  fun open(bytes: ByteArray): AudioPlayer
}

object Device {
  val clipboard = Key<Clipboard>("clipboard")
  val audio = Key<AudioProvider>("audio")
}

@Composable
fun MoleculeAudioControls(
  player: AudioPlayer,
  onFailure: (Exception) -> Unit,
) {
  val scope = rememberCoroutineScope()
  DisposableEffect(player) { onDispose { player.pause() } }
  Row {
    TextButton(onClick = {
      scope.launch {
        try {
          player.play()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (failure: Exception) {
          onFailure(failure)
        }
      }
    }) { Text(t("audio.play", "Play")) }
    TextButton(onClick = { player.pause() }) { Text(t("audio.pause", "Pause")) }
    TextButton(onClick = {
      player.pause()
      player.seek(0)
    }) { Text(t("audio.stop", "Stop")) }
  }
}
