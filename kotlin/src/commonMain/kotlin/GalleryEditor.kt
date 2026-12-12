package dev.molecule
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.size
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.decodeToImageBitmap

data class EditableImage(
  val name: String,
  val painter: Painter,
)

fun <T : Any> placeImages(
  slots: List<T?>,
  incoming: List<T?>,
  target: Int?,
  maxImages: Int,
): List<T?> {
  val next = slots.take(maxImages.coerceAtLeast(0)).toMutableList()
  if (target != null) {
    if (target in next.indices && incoming.isNotEmpty()) next[target] = incoming.first()
  } else {
    for (item in incoming) {
      val index = next.indexOf(null)
      if (index < 0) break
      next[index] = item
    }
  }
  return next
}

@Composable
fun MoleculeImageGalleryEditor(
  slots: List<EditableImage?>,
  onChange: (List<EditableImage?>) -> Unit,
  picker: FilePickerProvider,
  onPickFiles: (suspend (List<PickedFile>) -> List<EditableImage?>)? = null,
  maxImages: Int = 24,
  maxBytes: Int = 8 * 1024 * 1024,
  drops: Flow<List<PickedFile>>? = null,
  header: ContentSlot? = null,
  counter: ContentSlot? = null,
  status: ContentSlot? = null,
  dropContent: ContentSlot? = null,
  removeMessage: String = t("imageGalleryEditor.remove.message", "Remove this image?"),
) {
  require(maxBytes > 0 && maxImages >= 0)
  val scope = rememberCoroutineScope()
  val latest by rememberUpdatedState(slots)
  val limit by rememberUpdatedState(maxImages)
  val change by rememberUpdatedState(onChange)
  var removal by remember { mutableStateOf<Pair<Int, EditableImage>?>(null) }
  var busy by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }
  val options = FilePickerOptions("image/*", multiple = true, maxSize = maxBytes.toLong())
  val tokens = LocalTokens.current
  val add = t("imageGalleryEditor.aria.addImage", "Add image")
  val remove = t("imageGalleryEditor.aria.removeImage", "Remove image")

  fun load(
    target: Int?,
    files: List<PickedFile>? = null,
  ) {
    if (busy) return
    busy = true
    failed = false
    scope.launch {
      try {
        val chosen = files ?: picker.pickFiles(options.copy(multiple = target == null))
        val available = if (target == null) latest.take(limit).count { it == null } else 1
        val accepted = chosen.filter(options::accepts).take(available)
        if (chosen.isNotEmpty() && accepted.isEmpty()) failed = true
        if (accepted.isEmpty()) return@launch
        val images =
          onPickFiles?.invoke(accepted) ?: accepted.map {
            EditableImage(it.name, BitmapPainter(it.bytes(maxBytes).decodeToImageBitmap()))
          }
        currentCoroutineContext().ensureActive()
        if (target == null || latest.getOrNull(target) == null) change(placeImages(latest, images, target, limit))
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        failed = true
      } finally {
        busy = false
      }
    }
  }
  Column(verticalArrangement = Arrangement.spacedBy(tokens.gap / 2)) {
    header?.invoke()
    counter?.invoke()
    MoleculeFileDropzone(picker, {
      load(null, it)
    }, options, onRejected = {
      failed = true
    }, disabled = busy || slots.take(maxImages).none { it == null }, drops = drops, content = dropContent)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(tokens.gap / 2)) {
      slots.take(maxImages).forEachIndexed { index, image ->
        val label = (if (image == null) add else remove) + " " + (index + 1)
        IconButton({
          if (image == null) load(index) else removal = index to image
        }, Modifier.size(tokens.control).semantics { contentDescription = label }, enabled = !busy) {
          if (image == null) Text("+") else Image(image.painter, image.name)
        }
      }
    }
    status?.invoke()
    if (failed) Text(t("imageGalleryEditor.selectionError", "Unable to add image"), color = MaterialTheme.colorScheme.error)
  }
  MoleculeConfirmDialog(removal != null, t("imageGalleryEditor.remove.title", "Remove image?"), removeMessage, {
    removal?.let { (index, image) ->
      if (latest.getOrNull(index) === image) change(latest.toMutableList().apply { this[index] = null })
    }
    removal = null
  }, { removal = null })
}
