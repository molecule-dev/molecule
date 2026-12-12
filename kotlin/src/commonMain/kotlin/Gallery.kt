package dev.molecule

import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.window.Dialog

data class GalleryItem(
  val src: String,
  val width: Int,
  val height: Int,
  val thumbnail: String? = null,
  val alt: String? = null,
  val caption: String? = null,
)

data class GalleryOptions(
  val items: List<GalleryItem>,
  val startIndex: Int = 0,
  val onClose: () -> Unit = {},
  val showThumbnails: Boolean = true,
  val showCounter: Boolean = true,
  val zoomable: Boolean = true,
)

interface GalleryInstance {
  val currentIndex: Int
  val isOpen: Boolean

  fun open(index: Int? = null)

  fun close()

  fun next()

  fun previous()

  fun goTo(index: Int)
}

interface GalleryProvider {
  val name: String

  fun createGallery(options: GalleryOptions): GalleryInstance
}

val galleryKey = Key<GalleryProvider>("gallery")

object ComposeGallery : GalleryProvider {
  override val name = "compose"

  override fun createGallery(options: GalleryOptions): GalleryInstance =
    object : GalleryInstance {
      override var currentIndex by mutableIntStateOf(options.startIndex.coerceIn(0, options.items.lastIndex.coerceAtLeast(0)))
        private set
      override var isOpen by mutableStateOf(false)
        private set

      override fun open(index: Int?) {
        if (index != null) goTo(index)
        isOpen = options.items.isNotEmpty()
      }

      override fun close() {
        if (!isOpen) return
        isOpen = false
        options.onClose()
      }

      override fun next() = goTo(currentIndex + 1)

      override fun previous() = goTo(currentIndex - 1)

      override fun goTo(index: Int) {
        if (index in options.items.indices) currentIndex = index
      }
    }
}

@Composable
fun MoleculeGallery(
  instance: GalleryInstance,
  options: GalleryOptions,
  painter: @Composable (String) -> Painter,
) {
  if (!instance.isOpen) return
  val index = instance.currentIndex
  val item = options.items.getOrNull(index) ?: return
  Dialog(onDismissRequest = instance::close) {
    MoleculeCard {
      var scale by remember(item) { mutableFloatStateOf(1f) }
      var pan by remember(item) { mutableStateOf(Offset.Zero) }
      val transform =
        rememberTransformableState { zoom, offset, _ ->
          scale = (scale * zoom).coerceIn(1f, 6f)
          pan = if (scale == 1f) Offset.Zero else pan + offset
        }
      Image(
        painter(item.src),
        item.alt ?: item.caption,
        Modifier
          .fillMaxWidth()
          .clipToBounds()
          .graphicsLayer {
            scaleX = scale
            scaleY = scale
            translationX = pan.x.coerceIn(-size.width * (scale - 1) / 2, size.width * (scale - 1) / 2)
            translationY = pan.y.coerceIn(-size.height * (scale - 1) / 2, size.height * (scale - 1) / 2)
          }.transformable(transform, enabled = options.zoomable),
      )
      item.caption?.let { Text(it) }
      if (options.showCounter) {
        Text(
          t(
            "gallery.counter",
            "{{current}} / {{total}}",
            mapOf(
              "current" to (index + 1).toString(),
              "total" to options.items.size.toString(),
            ),
          ),
        )
      }
      if (options.showThumbnails) {
        Row(Modifier.horizontalScroll(rememberScrollState())) {
          options.items.forEachIndexed { i, image ->
            Image(
              painter(image.thumbnail ?: image.src),
              image.alt ?: image.caption,
              Modifier.size(LocalTokens.current.control).clickable {
                instance.goTo(i)
              },
            )
          }
        }
      }
      Row {
        TextButton(instance::previous, enabled = index > 0) { Text(t("common.previous", "Previous")) }
        TextButton(instance::next, enabled = index < options.items.lastIndex) { Text(t("common.next", "Next")) }
        TextButton(instance::close) { Text(t("common.close", "Close")) }
      }
    }
  }
}
