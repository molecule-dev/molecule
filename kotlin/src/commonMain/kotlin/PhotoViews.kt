package dev.molecule
import androidx.compose.foundation.Image
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.window.Dialog
import kotlinx.coroutines.delay
import androidx.compose.ui.input.key.Key as ComposeKey

@Composable
fun MoleculeCarousel(
  slides: List<ContentSlot>,
  index: Int? = null,
  onChange: (Int) -> Unit = {},
  showArrows: Boolean = true,
  showDots: Boolean = true,
  autoplayMs: Long = 0,
  pauseOnHover: Boolean = true,
  loop: Boolean = true,
) {
  if (slides.isEmpty()) return
  var local by remember { mutableIntStateOf(0) }
  val active = (index ?: local).coerceIn(slides.indices)
  val change by rememberUpdatedState(onChange)
  val interactions = remember { MutableInteractionSource() }
  val hovered by interactions.collectIsHoveredAsState()

  fun select(next: Int) {
    val normalized = if (loop) next.mod(slides.size) else next.coerceIn(slides.indices)
    if (index == null) local = normalized
    change(normalized)
  }
  LaunchedEffect(autoplayMs, hovered, pauseOnHover, active, loop, slides.size, index) {
    if (autoplayMs > 0 && slides.size > 1 && !(pauseOnHover && hovered)) {
      while (true) {
        delay(autoplayMs)
        select(active + 1)
      }
    }
  }
  Column(Modifier.fillMaxWidth().hoverable(interactions)) {
    slides[active]()
    if (slides.size > 1) {
      if (showArrows) {
        Row {
          TextButton({ select(active - 1) }) { Text(t("carousel.previous", "Previous")) }
          TextButton({ select(active + 1) }) { Text(t("carousel.next", "Next")) }
        }
      }
      if (showDots) {
        FlowRow {
          for (i in slides.indices) {
            val label = t("carousel.goTo", "Go to slide {{index}}", mapOf("index" to (i + 1).toString()))
            TextButton(
              { select(i) },
              Modifier.semantics {
                contentDescription = label
                selected = i == active
              },
            ) {
              Text(
                if (i ==
                  active
                ) {
                  "●"
                } else {
                  "○"
                },
                color = if (i == active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outline,
              )
            }
          }
        }
      }
    }
  }
}

@Composable
fun MoleculeImageGallery(
  images: List<GalleryItem>,
  painter: @Composable (String) -> Painter,
  selectedIndex: Int? = null,
  onSelect: (Int) -> Unit = {},
  maxThumbnails: Int = 4,
) {
  if (images.isEmpty()) return
  var internal by remember { mutableIntStateOf(0) }
  val selected = (selectedIndex ?: internal).coerceIn(images.indices)
  val tokens = LocalTokens.current
  val image = images[selected]
  val label = image.alt ?: t("imageGallery.aria.image", "Image {{number}}", mapOf("number" to (selected + 1).toString()))
  Column(verticalArrangement = Arrangement.spacedBy(tokens.gap / 2)) {
    Image(painter(image.src), label, Modifier.fillMaxWidth().heightIn(max = tokens.width))
    if (images.size > 1) {
      val visible = images.take(maxThumbnails.coerceAtLeast(0))
      FlowRow(horizontalArrangement = Arrangement.spacedBy(tokens.gap / 2)) {
        visible.forEachIndexed { i, item ->
          val alt = item.alt ?: t("imageGallery.aria.image", "Image {{number}}", mapOf("number" to (i + 1).toString()))
          Image(
            painter(item.thumbnail ?: item.src),
            alt,
            Modifier.size(tokens.control).selectable(selected == i, role = Role.Button) {
              if (selectedIndex == null) internal = i
              onSelect(i)
            },
          )
        }
        val extra = images.size - visible.size
        if (extra > 0) Text(t("imageGallery.overflow.more", "+{{count}}", mapOf("count" to extra.toString())))
      }
    }
  }
}

@Composable
fun MoleculePhotoLightbox(
  photos: List<GalleryItem>,
  open: Boolean,
  onClose: () -> Unit,
  painter: @Composable (String) -> Painter,
  initialIndex: Int = 0,
  onIndexChange: (Int) -> Unit = {},
) {
  if (!open || photos.isEmpty()) return
  var index by remember(initialIndex, photos.size) { mutableIntStateOf(initialIndex.coerceIn(photos.indices)) }

  fun move(step: Int) {
    index = (index + step).mod(photos.size)
    onIndexChange(index)
  }
  val photo = photos[index]
  Dialog(onDismissRequest = onClose) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    MoleculeCard {
      Column(
        Modifier.onPreviewKeyEvent {
          if (it.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
          when (it.key) {
            ComposeKey.DirectionLeft -> {
              move(-1)
              true
            }
            ComposeKey.DirectionRight -> {
              move(1)
              true
            }
            ComposeKey.Escape -> {
              onClose()
              true
            }
            else -> false
          }
        },
      ) {
        val params = mapOf("index" to (index + 1).toString(), "total" to photos.size.toString())
        Text(t("lightbox.counter", "Image {{index}} of {{total}}", params))
        Image(
          painter(photo.src),
          photo.alt ?: t("lightbox.image", "Image {{index}}", params),
          Modifier.fillMaxWidth().heightIn(max = LocalTokens.current.width),
        )
        photo.caption?.let { Text(it) }
        Row {
          if (photos.size > 1) {
            TextButton({ move(-1) }) { Text(t("lightbox.previous", "Previous")) }
            TextButton({ move(1) }) { Text(t("lightbox.next", "Next")) }
          }
          TextButton(onClose, Modifier.focusRequester(focus)) { Text(t("lightbox.close", "Close")) }
        }
      }
    }
  }
}
