package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

enum class SparkVariant { Line, Bar, Dot }

internal fun sparkPoints(
  values: List<Float>,
  width: Float,
  height: Float,
): List<Offset> {
  if (values.isEmpty()) return emptyList()
  val min = values.min()
  val range = (values.max() - min).takeIf { it > 0 } ?: 1f
  return values.mapIndexed { i, v -> Offset(i * width / values.lastIndex.coerceAtLeast(1), height - (v - min) / range * height) }
}

private fun Modifier.imageLabel(label: String) =
  semantics {
    role = Role.Image
    contentDescription = label
  }

@Composable
fun MoleculeSparkline(
  values: List<Float>,
  modifier: Modifier = Modifier,
  variant: SparkVariant = SparkVariant.Line,
  width: Dp = LocalTokens.current.gap * 5,
  height: Dp = LocalTokens.current.gap * 1.5f,
  color: Color = LocalContentColor.current,
  label: String? = null,
) {
  if (values.isEmpty()) return
  val description = label ?: t("sparkline.aria.trendSparkline", "Trend sparkline")
  val weight = LocalTokens.current.gap * 0.09375f
  Canvas(modifier.size(width, height).imageLabel(description)) {
    val points = sparkPoints(values, size.width, size.height)
    val stroke = weight.toPx()
    when (variant) {
      SparkVariant.Line -> points.zipWithNext { a, b -> drawLine(color, a, b, stroke) }
      SparkVariant.Dot -> points.forEach { drawCircle(color, stroke, it) }
      SparkVariant.Bar -> {
        val step = size.width / values.size
        val gap = (stroke * 4 / 3).coerceAtMost(step / 2)
        points.forEachIndexed { index, point -> drawRect(color, Offset(index * step, point.y), Size(step - gap, size.height - point.y)) }
      }
    }
  }
}

data class ProgressRing(
  val value: Float,
  val max: Float,
  val color: Color,
  val label: String? = null,
) {
  val fraction get() = (value / (max.takeIf { it > 0 } ?: 1f)).coerceIn(0f, 1f)
}

@Composable
fun MoleculeProgressRings(
  rings: List<ProgressRing>,
  modifier: Modifier = Modifier,
  diameter: Dp = LocalTokens.current.gap * 10,
  strokeWidth: Dp = LocalTokens.current.gap * 0.75f,
  gap: Dp = LocalTokens.current.gap / 4,
  cap: StrokeCap = StrokeCap.Round,
  tag: String = "progress-rings",
  label: String? = null,
) {
  val description = label ?: t("progressRings.summary", "Progress rings ({{count}} rings)", mapOf("count" to rings.size.toString()))
  Box(modifier.size(diameter).testTag(tag).imageLabel(description)) {
    rings.forEachIndexed { index, ring ->
      val inset = strokeWidth / 2 + (strokeWidth + gap) * index
      if (inset * 2 < diameter) {
        val ringLabel = ring.label ?: t("progressRings.ring", "Ring {{index}}", mapOf("index" to (index + 1).toString()))
        Canvas(Modifier.matchParentSize().imageLabel(ringLabel)) {
          val start = inset.toPx()
          val length = size.minDimension - start * 2
          if (length > 0) {
            val style = Stroke(strokeWidth.toPx(), cap = cap)
            drawCircle(ring.color, length / 2, alpha = RING_TRACK_ALPHA, style = style)
            drawArc(ring.color, -90f, 360f * ring.fraction, false, Offset(start, start), Size(length, length), style = style)
          }
        }
      }
    }
  }
}

private const val RING_TRACK_ALPHA = 0.18f

enum class RatingSize(
  val scale: Float,
) {
  Small(0.75f),
  Medium(1f),
  Large(1.25f),
}

@Composable
fun MoleculeRatingDisplay(
  value: Float,
  modifier: Modifier = Modifier,
  max: Int = 5,
  reviewCount: Int? = null,
  onReviewsClick: (() -> Unit)? = null,
  size: RatingSize = RatingSize.Medium,
  onChange: ((Int) -> Unit)? = null,
  label: String? = null,
) {
  val tokens = LocalTokens.current
  val full = tokens.color("warning")
  val empty = tokens.color("secondary")

  fun args(number: String) = mapOf("value" to number, "max" to max.toString())
  val description = label ?: t("ratingDisplay.aria.rating", "Rating: {{value}} of {{max}}", args(value.toString().removeSuffix(".0")))
  Row(modifier) {
    Row(if (onChange == null) Modifier.imageLabel(description) else Modifier.semantics { contentDescription = description }) {
      repeat(max) { index ->
        val fill = (value - index).coerceIn(0f, 1f)
        val action =
          if (onChange != null) {
            val rate = t("ratingDisplay.aria.rate", "Rate {{value}} of {{max}}", args((index + 1).toString()))
            Modifier.selectable(index < value.roundToInt(), role = Role.Button) { onChange(index + 1) }.semantics {
              contentDescription =
                rate
            }
          } else {
            Modifier
          }
        Canvas(action.size(tokens.gap * size.scale)) {
          val star = Path()
          for (i in 0..9) {
            val angle = i * PI / 5 - PI / 2
            val radius = center.x * if (i % 2 == 0) 1f else 0.45f
            val x = center.x + radius * cos(angle).toFloat()
            val y = center.y + radius * sin(angle).toFloat()
            if (i == 0) star.moveTo(x, y) else star.lineTo(x, y)
          }
          star.close()
          drawPath(star, empty)
          clipRect(right = this.size.width * fill) { drawPath(star, full) }
        }
      }
    }
    if (reviewCount !=
      null
    ) {
      Text("($reviewCount)", if (onReviewsClick != null) Modifier.clickable(role = Role.Button, onClick = onReviewsClick) else Modifier)
    }
  }
}
