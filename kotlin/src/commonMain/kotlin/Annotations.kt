package dev.molecule
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Card
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.zIndex
import kotlin.math.roundToInt

enum class SlideAspect(
  val ratio: Float,
) {
  Wide(16f / 9f),
  Standard(4f / 3f),
  Square(1f),
}

@Composable
fun MoleculeSlideThumbnail(
  index: Int,
  active: Boolean = false,
  onClick: (() -> Unit)? = null,
  aspect: SlideAspect = SlideAspect.Wide,
  width: Dp = LocalTokens.current.gap * 10,
  content: ContentSlot? = null,
) {
  val gap = LocalTokens.current.gap
  val label = t("slideThumbnail.label", "Slide {{index}}", mapOf("index" to index.toString()))
  val border = if (active) Modifier.border(gap / 8, MaterialTheme.colorScheme.primary) else Modifier
  val action = if (onClick == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onClick)
  Box(
    Modifier.width(width).aspectRatio(aspect.ratio).then(action).then(border).semantics {
      contentDescription = label
      selected = active
    },
  ) {
    content?.invoke()
    Text(index.toString(), Modifier.align(Alignment.BottomStart).padding(gap / 4), style = MaterialTheme.typography.labelSmall)
  }
}

enum class PopupSide { Top, Bottom, Left, Right }

data class AnnotationPin(
  val id: String,
  val position: Offset,
  val label: String? = null,
  val note: ContentSlot? = null,
)

fun annotationPosition(
  point: Offset,
  size: IntSize,
  normalised: Boolean,
): Offset = if (normalised) Offset(point.x / size.width.coerceAtLeast(1), point.y / size.height.coerceAtLeast(1)) else point

@Composable
fun MoleculeAnnotationLayer(
  pins: List<AnnotationPin>,
  modifier: Modifier = Modifier,
  activePinId: String? = null,
  onPinClick: ((String) -> Unit)? = null,
  onSurfaceClick: ((Offset) -> Unit)? = null,
  normalised: Boolean = true,
  popupSide: PopupSide = PopupSide.Right,
  content: ContentSlot? = null,
) {
  val add by rememberUpdatedState(onSurfaceClick)
  var bounds by remember { mutableStateOf(IntSize.Zero) }
  val layer = t("annotationPin.aria.layer", "Annotation layer")
  val addLabel = t("annotationPin.aria.addPin", "Add annotation pin")
  val marker = t("annotationPin.aria.marker", "Annotation pin")
  val details = t("annotationPin.aria.popup", "Annotation details")
  val gap = LocalTokens.current.gap
  val diameter = LocalTokens.current.control
  val overlay =
    if (onSurfaceClick == null) {
      Modifier
    } else {
      Modifier
        .pointerInput(normalised) {
          detectTapGestures { point -> add?.invoke(annotationPosition(point, size, normalised)) }
        }.semantics {
          onClick(addLabel) {
            add?.invoke(annotationPosition(Offset(bounds.width / 2f, bounds.height / 2f), bounds, normalised))
            true
          }
        }
    }
  Box(modifier.onSizeChanged { bounds = it }.semantics { contentDescription = layer }) {
    content?.invoke()
    if (onSurfaceClick != null) Box(Modifier.matchParentSize().then(overlay))
    for (pin in pins) {
      key(pin.id) {
        val active = pin.id == activePinId
        val point = if (normalised) Offset(pin.position.x * bounds.width, pin.position.y * bounds.height) else pin.position
        val label = pin.label ?: marker
        FilledIconButton(
          { onPinClick?.invoke(pin.id) },
          Modifier
            .size(diameter)
            .offset { IntOffset((point.x - diameter.toPx() / 2).roundToInt(), (point.y - diameter.toPx() / 2).roundToInt()) }
            .semantics {
              contentDescription = label
              selected = active
            }.zIndex(if (active) 1f else 0f),
          enabled = onPinClick != null,
        ) { Text(pin.label ?: "•") }
        if (active) {
          var popup by remember { mutableStateOf(IntSize.Zero) }
          Card(
            Modifier
              .onSizeChanged { popup = it }
              .offset {
                val r = diameter.roundToPx() / 2
                val x = point.x.roundToInt()
                val y = point.y.roundToInt()
                val dx =
                  when (popupSide) {
                    PopupSide.Left -> x - popup.width - r
                    PopupSide.Right -> x + r
                    else -> x - popup.width / 2
                  }
                val dy =
                  when (popupSide) {
                    PopupSide.Top -> y - popup.height - r
                    PopupSide.Bottom -> y + r
                    else -> y - popup.height / 2
                  }
                IntOffset(
                  dx.coerceIn(0, (bounds.width - popup.width).coerceAtLeast(0)),
                  dy.coerceIn(0, (bounds.height - popup.height).coerceAtLeast(0)),
                )
              }.semantics { contentDescription = details }
              .zIndex(2f),
          ) {
            Box(Modifier.padding(gap / 2)) {
              if (pin.note != null) pin.note.invoke() else Text(t("annotationPin.empty", "No notes for this pin."))
            }
          }
        }
      }
    }
  }
}
