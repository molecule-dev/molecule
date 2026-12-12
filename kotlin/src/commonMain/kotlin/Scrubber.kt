package dev.molecule
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import androidx.compose.ui.input.key.Key as MediaKey

fun timeToFrame(
  seconds: Double,
  fps: Double,
): Int = if (seconds.isFinite() && seconds > 0 && fps.isFinite() && fps > 0)(seconds * fps).roundToInt() else 0

fun frameToTime(
  frame: Int,
  fps: Double,
): Double = if (frame > 0 && fps.isFinite() && fps > 0)frame / fps else 0.0

fun snapTimeToFrame(
  time: Double,
  fps: Double,
  duration: Double,
): Double {
  val limit = duration.takeIf { it > 0 && it.isFinite() } ?: return 0.0
  val bounded = time.takeIf { it.isFinite() }?.coerceIn(0.0, limit) ?: 0.0
  return frameToTime(timeToFrame(bounded, fps), fps)
}

data class FilmstripTick(
  val time: Double,
  val position: Double,
)

fun filmstripTicks(
  duration: Double,
  count: Int,
): List<FilmstripTick> {
  val safeCount = count.coerceIn(1, 1000)
  val length = duration.takeIf { it.isFinite() && it > 0 } ?: 0.0
  return List(safeCount) { i ->
    val fraction = i.toDouble() / (safeCount - 1).coerceAtLeast(1)
    FilmstripTick(length * fraction, fraction)
  }
}

data class Thumbnail(
  val time: Double,
  val content: @Composable () -> Unit,
)

fun closestThumbnail(
  thumbnails: List<Thumbnail>,
  time: Double,
) = thumbnails.minByOrNull { abs(it.time - time) }

@Composable
fun MoleculeVideoScrubber(
  duration: Double,
  currentTime: Double,
  fps: Double = 24.0,
  thumbnails: List<Thumbnail> = emptyList(),
  showFrameNumber: Boolean = true,
  thumbnailCount: Int = 12,
  thumbnailHeight: Dp = LocalTokens.current.control,
  onSeek: ((Double) -> Unit)? = null,
) {
  val total = duration.takeIf { it.isFinite() && it > 0 } ?: 0.0
  val seconds = currentTime.takeIf { it.isFinite() }?.coerceIn(0.0, total) ?: 0.0
  val rate = fps.takeIf { it.isFinite() && it > 0 } ?: 24.0
  val current = timeToFrame(seconds, rate)
  val frames = timeToFrame(total, rate)
  val hundredths = (seconds * 100).roundToLong()
  val time = "${hundredths / 100}.${(hundredths % 100).toString().padStart(2,'0')}"
  val args = mapOf("time" to time, "frame" to current.toString(), "total" to frames.toString())
  val label = t("videoScrubber.aria.root", "Video scrubber")
  val strip = t("videoScrubber.aria.strip", "Filmstrip — playhead at {{time}}s (frame {{frame}})", args)
  val readout = t("videoScrubber.aria.frameReadout", "Frame {{frame}} of {{total}}", args)

  fun seek(value: Double) {
    onSeek?.invoke(snapTimeToFrame(value, rate, total).coerceAtMost(total))
  }
  Column(Modifier.fillMaxWidth().semantics { contentDescription = label }) {
    if (thumbnails.isEmpty()) {
      Text(t("videoScrubber.thumbnails.empty", "No preview"))
    } else {
      Row(Modifier.fillMaxWidth().height(thumbnailHeight)) {
        val alt = t("videoScrubber.aria.thumbnail", "Frame preview")
        filmstripTicks(total, thumbnailCount).forEach { tick ->
          val closest = closestThumbnail(thumbnails, tick.time)
          Box(Modifier.weight(1f).semantics { contentDescription = alt }) { closest?.content?.invoke() }
        }
      }
    }
    Slider(
      value = seconds.toFloat(),
      onValueChange = { seek(it.toDouble()) },
      valueRange = 0f..(if (total > 0)total.toFloat() else 1f),
      enabled = onSeek != null && total > 0,
      modifier =
        Modifier.semantics { contentDescription = strip }.onPreviewKeyEvent { event ->
          if (event.type != KeyEventType.KeyDown || onSeek == null || total <= 0)return@onPreviewKeyEvent false
          when (event.key) {
            MediaKey.DirectionLeft -> seek(if (event.isShiftPressed)seconds - 1 else frameToTime(current - 1, rate))
            MediaKey.DirectionRight -> seek(if (event.isShiftPressed)seconds + 1 else frameToTime(current + 1, rate))
            MediaKey.MoveHome -> seek(0.0)
            MediaKey.MoveEnd -> seek(total)
            else -> return@onPreviewKeyEvent false
          }
          true
        },
    )
    if (showFrameNumber) {
      Text(
        "#$current " + t("videoScrubber.frameReadout.total", "/ {{total}} frames", args),
        Modifier.semantics { contentDescription = readout },
        style = MaterialTheme.typography.labelMedium,
      )
    }
  }
}
