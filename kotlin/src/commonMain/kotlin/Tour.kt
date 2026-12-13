package dev.molecule

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import kotlinx.coroutines.launch

enum class Placement { Top, Bottom, Left, Right }

data class TourStep(
  val target: String,
  val title: String,
  val content: String,
  val placement: Placement = Placement.Bottom,
  val action: () -> Unit = {},
  val beforeShow: suspend () -> Unit = {},
)

data class TourOptions(
  val steps: List<TourStep>,
  val onComplete: () -> Unit = {},
  val onCancel: () -> Unit = {},
  val showProgress: Boolean = true,
  val showButtons: Boolean = true,
  val overlay: Boolean = true,
  val overlayOverride: Boolean? = null,
  val showButtonsOverride: Boolean? = null,
)

interface Tour {
  val options: TourOptions
  val active: Boolean
  val index: Int
  val preparing: Boolean
  val step get() = if (active) options.steps.getOrNull(index) else null

  fun hasOverlay(): Boolean = options.overlayOverride ?: options.overlay

  fun hasButtons(): Boolean = options.showButtonsOverride ?: options.showButtons

  suspend fun start()

  suspend fun next()

  suspend fun previous()

  fun cancel()

  fun complete()
}

interface TourProvider {
  val name: String

  fun createTour(options: TourOptions): Tour
}

val tourKey = Key<TourProvider>("tour")

fun Registry.setTourProvider(provider: TourProvider) = bond(tourKey, provider)

fun Registry.getTourProvider(): TourProvider? = get(tourKey)

fun Registry.hasTourProvider(): Boolean = isBonded(tourKey)

fun Registry.requireTourProvider(): TourProvider = get(tourKey) ?: error("Tour provider not configured. Bond a tour provider first.")

object ComposeTours : TourProvider {
  override val name = "compose"

  override fun createTour(options: TourOptions): Tour = GuidedTour(options.copy(steps = options.steps.toList()))
}

private class GuidedTour(
  override val options: TourOptions,
) : Tour {
  private var generation = 0
  override var active by mutableStateOf(false)
    private set
  override var index by mutableStateOf(0)
    private set
  override var preparing by mutableStateOf(false)
    private set

  private suspend fun display(next: Int) {
    if (next !in options.steps.indices || preparing) return
    val ticket = ++generation
    val entry = options.steps[next]
    preparing = true
    try {
      entry.beforeShow()
      if (generation != ticket) return
      index = next
      active = true
      entry.action()
    } finally {
      if (generation == ticket) preparing = false
    }
  }

  override suspend fun start() = display(0)

  override suspend fun next() {
    if (active) display(index + 1)
  }

  override suspend fun previous() {
    if (active) display(index - 1)
  }

  private fun end(callback: () -> Unit) {
    if (!active && !preparing) return
    generation++
    preparing = false
    active = false
    callback()
  }

  override fun complete() = end(options.onComplete)

  override fun cancel() = end(options.onCancel)
}

internal class TourPosition(
  private val placement: Placement,
) : PopupPositionProvider {
  override fun calculatePosition(
    anchorBounds: IntRect,
    windowSize: IntSize,
    layoutDirection: LayoutDirection,
    popupContentSize: IntSize,
  ): IntOffset {
    val center = anchorBounds.center
    val x =
      when (placement) {
        Placement.Left -> anchorBounds.left - popupContentSize.width
        Placement.Right -> anchorBounds.right
        else -> center.x - popupContentSize.width / 2
      }
    val y =
      when (placement) {
        Placement.Top -> anchorBounds.top - popupContentSize.height
        Placement.Bottom -> anchorBounds.bottom
        else -> center.y - popupContentSize.height / 2
      }
    return IntOffset(
      x.coerceIn(0, (windowSize.width - popupContentSize.width).coerceAtLeast(0)),
      y.coerceIn(
        0,
        (
          windowSize.height -
            popupContentSize.height
        ).coerceAtLeast(0),
      ),
    )
  }
}

/** Place alongside the target inside its Box. Only the current anchor creates a popup. */
@Composable
fun MoleculeTourAnchor(
  target: String,
  tour: Tour,
) {
  val step = tour.step ?: return
  if (step.target != target) return
  val scope = rememberCoroutineScope()
  Popup(
    popupPositionProvider = TourPosition(step.placement),
    onDismissRequest = tour::cancel,
    properties = PopupProperties(focusable = tour.options.overlay),
  ) {
    MoleculeCard {
      Text(
        step.title,
        Modifier.widthIn(max = LocalTokens.current.width).semantics {
          heading()
          paneTitle = step.title
        },
        style = MaterialTheme.typography.titleMedium,
      )
      Text(step.content, Modifier.widthIn(max = LocalTokens.current.width))
      if (tour.options.showProgress) {
        MoleculeProgressBar(
          (tour.index + 1).toFloat(),
          tour.options.steps.size
            .toFloat(),
          valueLabel = "${tour.index + 1} / ${tour.options.steps.size}",
        )
      }
      Row {
        TextButton(tour::cancel) { Text(t("tour.cancel", "Cancel")) }
        if (tour.options.showButtons) {
          if (tour.index > 0) TextButton({ scope.launch { tour.previous() } }, enabled = !tour.preparing) { Text(t("tour.back", "Back")) }
          if (tour.index == tour.options.steps.lastIndex) {
            TextButton(tour::complete, enabled = !tour.preparing) { Text(t("tour.done", "Done")) }
          } else {
            TextButton({ scope.launch { tour.next() } }, enabled = !tour.preparing) { Text(t("tour.next", "Next")) }
          }
        }
      }
    }
  }
}
