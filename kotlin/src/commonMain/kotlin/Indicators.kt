package dev.molecule

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Dp
import kotlin.math.abs

enum class Tone(
  val key: String,
) {
  Success("success"),
  Warning("warning"),
  Error("error"),
  Info("info"),
  Neutral("secondary"),
  Primary("primary"),
}

enum class Trend(
  val arrow: String,
  val tone: Tone,
) {
  Up("▲", Tone.Success),
  Down("▼", Tone.Error),
  Flat("–", Tone.Neutral),
}

enum class Presence(
  val tone: Tone,
) {
  Online(Tone.Success),
  Away(Tone.Warning),
  Busy(Tone.Error),
  Offline(Tone.Neutral),
}

@Composable
private fun toneColor(tone: Tone) = LocalTokens.current.color(tone.key)

@Composable
private fun contrast(background: Color): Color {
  val tokens = LocalTokens.current
  val choices = listOf(tokens.color("text"), tokens.color("textInverse"))
  return choices.maxBy {
    val light = maxOf(it.luminance(), background.luminance())
    val dark = minOf(it.luminance(), background.luminance())
    (light + 0.05f) / (dark + 0.05f)
  }
}

@Composable
fun MoleculeStatusBadge(
  label: String,
  kind: Tone = Tone.Neutral,
  uppercase: Boolean = false,
  modifier: Modifier = Modifier,
  icon: (@Composable () -> Unit)? = null,
) {
  val color = toneColor(kind)
  val gap = LocalTokens.current.gap
  Surface(modifier, shape = CircleShape, color = color, contentColor = contrast(color)) {
    Row(Modifier.padding(horizontal = gap / 2, vertical = gap / 4), Arrangement.spacedBy(gap / 4), Alignment.CenterVertically) {
      icon?.invoke()
      Text(if (uppercase) label.uppercase() else label, style = MaterialTheme.typography.labelMedium)
    }
  }
}

@Composable
fun MoleculeNotificationDot(
  visible: Boolean = true,
  variant: Tone = Tone.Error,
  size: Dp = LocalTokens.current.gap / 2,
  modifier: Modifier = Modifier,
) {
  if (visible) Box(modifier.size(size).background(toneColor(variant), CircleShape))
}

@Composable
fun MoleculeStatusPill(
  label: String,
  kind: Tone = Tone.Neutral,
  dot: Boolean = true,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  Row(modifier.padding(horizontal = gap, vertical = gap / 4), Arrangement.spacedBy(gap / 4), Alignment.CenterVertically) {
    MoleculeNotificationDot(dot, kind)
    Text(label, style = MaterialTheme.typography.labelSmall)
  }
}

@Composable
fun MoleculeNotificationBadge(
  count: Int,
  hideOnZero: Boolean = true,
  max: Int = 99,
  modifier: Modifier = Modifier,
  variant: Tone = Tone.Error,
) {
  if (!hideOnZero || count > 0) {
    MoleculeStatusBadge(
      if (count >
        max
      ) {
        "$max+"
      } else {
        count.toString()
      },
      variant,
      modifier = modifier.semantics { contentDescription = count.toString() },
    )
  }
}

@Composable
fun MoleculeNotificationWrapper(
  count: Int,
  hideOnZero: Boolean = true,
  variant: Tone = Tone.Error,
  placement: Alignment = Alignment.TopEnd,
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit,
) {
  val overhang = LocalTokens.current.gap / 4
  val x = if (placement == Alignment.TopStart || placement == Alignment.BottomStart) -overhang else overhang
  val y = if (placement == Alignment.TopStart || placement == Alignment.TopEnd) -overhang else overhang
  Box(modifier) {
    content()
    Box(Modifier.align(placement).offset(x, y)) { MoleculeNotificationBadge(count, hideOnZero, variant = variant) }
  }
}

@Composable
fun BoxScope.MoleculeCornerDot(
  visible: Boolean = true,
  variant: Tone = Tone.Error,
  size: Dp = LocalTokens.current.gap / 2,
  modifier: Modifier = Modifier,
) {
  val inset = LocalTokens.current.gap / 8
  MoleculeNotificationDot(visible, variant, size, modifier.align(Alignment.TopEnd).offset(-inset, inset))
}

@Composable
fun MoleculePresenceDot(
  status: Presence,
  size: Dp = LocalTokens.current.gap * 0.625f,
  label: String? = null,
  modifier: Modifier = Modifier,
) {
  val name = status.name.lowercase()
  val translated = t("presenceIndicator.status.$name", name)
  val description = label ?: t("presenceIndicator.aria.presence", "Presence: {{status}}", mapOf("status" to translated))
  MoleculeNotificationDot(variant = status.tone, size = size, modifier = modifier.semantics { contentDescription = description })
}

@Composable
fun MoleculeAvatarWithPresence(
  status: Presence? = null,
  corner: Alignment = Alignment.BottomEnd,
  size: Dp = LocalTokens.current.gap * 0.625f,
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit,
) {
  Box(modifier) {
    content()
    if (status != null) {
      val stroke = LocalTokens.current.gap / 8
      MoleculePresenceDot(status, size, modifier = Modifier.align(corner).border(stroke, LocalTokens.current.color("surface"), CircleShape))
    }
  }
}

@Composable
fun MoleculeTrendChip(
  delta: Double,
  direction: Trend? = null,
  prefix: String = "",
  suffix: String = "%",
  pill: Boolean = false,
  label: String? = null,
  style: Modifier = Modifier,
) {
  val trend =
    direction ?: when {
      delta > 0 -> Trend.Up
      delta < 0 -> Trend.Down
      else -> Trend.Flat
    }
  val number = abs(delta).toString().removeSuffix(".0")
  val text = "$prefix${trend.arrow} $number$suffix"
  val modifier = style.semantics { contentDescription = label ?: text }
  if (pill) MoleculeStatusBadge(text, trend.tone, modifier = modifier) else Text(text, modifier, color = toneColor(trend.tone))
}

@Composable
fun MoleculeProgressBar(
  value: Float,
  max: Float = 100f,
  label: String? = null,
  valueLabel: String? = null,
  color: Tone = Tone.Primary,
  height: Dp =
    LocalTokens.current.gap /
      2,
  description: String? = null,
) {
  val name = label ?: t("progressBar.label", "Progress")
  val fraction = if (max == 0f) 0f else (value / max).coerceIn(0f, 1f)
  Column {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
      if (label != null) Text(label)
      if (valueLabel != null) Text(valueLabel)
    }
    LinearProgressIndicator(
      progress = { fraction },
      modifier =
        Modifier.fillMaxWidth().height(height).semantics {
          contentDescription = name
          if (description != null) {
            stateDescription =
              listOfNotNull(
                description,
                valueLabel ?: "${(fraction * 100).toInt()}%",
              ).joinToString(", ")
          }
        },
      color = toneColor(color),
    )
  }
}

@Composable
fun MoleculeProgressCard(
  title: String,
  value: Float,
  max: Float = 100f,
  description: String? = null,
  valueLabel: String? = null,
  color: Tone = Tone.Primary,
  icon: (@Composable () -> Unit)? = null,
  content: (@Composable () -> Unit)? = null,
) {
  MoleculeCard {
    icon?.invoke()
    MoleculeProgressBar(value, max, title, valueLabel, color, description = description)
    if (description != null) Text(description)
    content?.invoke()
  }
}
