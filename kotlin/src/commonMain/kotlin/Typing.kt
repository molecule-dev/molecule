package dev.molecule
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import kotlin.math.PI
import kotlin.math.cos

@Composable
fun MoleculeTypingIndicator(
  visible: Boolean = true,
  dotSize: Dp = LocalTokens.current.gap / 2,
  durationMs: Int = 1200,
  ariaLabel: String = t("typingIndicator.aria.label", "Typing…"),
) {
  if (!visible)return
  require(durationMs > 0)
  val clock = rememberInfiniteTransition()
  val phase by clock.animateFloat(0f, 1f, infiniteRepeatable(tween(durationMs, easing = LinearEasing)))
  val color = MaterialTheme.colorScheme.onSurfaceVariant
  Canvas(
    Modifier.size(dotSize * 5, dotSize * 2).semantics {
      contentDescription = ariaLabel
      liveRegion = LiveRegionMode.Polite
    },
  ) {
    val radius = dotSize.toPx() / 2
    repeat(3) { index ->
      val wave = (1 + cos(2 * PI * (phase - index / 3.0))).toFloat() / 2
      drawCircle(color, radius, Offset(radius * (1 + 4 * index), radius * (2.5f - wave)), alpha = 0.4f + 0.6f * wave)
    }
  }
}
