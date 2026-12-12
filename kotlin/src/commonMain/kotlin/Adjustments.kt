package dev.molecule

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlin.math.floor
import kotlin.math.pow
import kotlin.math.round
import androidx.compose.ui.input.key.Key as ComposeKey

enum class DividerLabel { Start, Center, End }

@Composable
fun MoleculeSectionDivider(
  modifier: Modifier = Modifier,
  align: DividerLabel = DividerLabel.Center,
  label: (@Composable () -> Unit)? = null,
) {
  if (label == null) {
    HorizontalDivider(modifier)
    return
  }
  Row(
    modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    if (align != DividerLabel.Start) HorizontalDivider(Modifier.weight(1f))
    label()
    if (align != DividerLabel.End) HorizontalDivider(Modifier.weight(1f))
  }
}

enum class FlagType { Boolean, Multivariate, Percentage, String }

data class FlagEnvironment(
  val id: String,
  val label: String,
  val enabled: Boolean,
  val rolloutPct: Int? = null,
)

data class FlagDefinition(
  val key: String,
  val name: String,
  val type: FlagType,
  val environments: List<FlagEnvironment>,
  val description: String? = null,
)

@Composable
fun MoleculeFeatureFlagRow(
  flag: FlagDefinition,
  modifier: Modifier = Modifier,
  onToggle: (String, String, Boolean) -> Unit,
) {
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    Row(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
      Text(flag.name, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleMedium)
      Text(t("flagType." + flag.type.name.lowercase(), flag.type.name))
    }
    Text(flag.key, style = MaterialTheme.typography.labelSmall)
    flag.description?.let { Text(it) }
    flag.environments.forEach { env ->
      val label =
        t(
          "featureFlagRow.aria.flagInEnvironment",
          "{{flag}} in {{environment}}",
          mapOf(
            "flag" to flag.key,
            "environment" to env.id,
          ),
        )
      Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(env.label, Modifier.weight(1f))
        Switch(env.enabled, { onToggle(flag.key, env.id, it) }, Modifier.semantics { contentDescription = label })
        if (flag.type == FlagType.Percentage && env.rolloutPct != null) Text("${env.rolloutPct}%")
      }
    }
  }
}

fun defaultResetValue(
  min: Double,
  bipolar: Boolean,
): Double = if (bipolar) 0.0 else min

fun defaultFormatter(unit: String = ""): (Double) -> String =
  { raw ->
    val clean = if (raw == 0.0) 0.0 else raw
    clean.toString().removeSuffix(".0") + unit
  }

fun keyboardNudge(
  step: Double,
  shift: Boolean,
): Double = step * if (shift) 10.0 else 1.0

private fun stepDecimalPlaces(step: Double): Int {
  val text = step.toString().lowercase()
  if ('e' in text) {
    val parts = text.split('e')
    val mantissaDecimals = parts[0].removeSuffix(".0").substringAfter('.', "").length
    val exp = parts.getOrNull(1)?.toIntOrNull() ?: 0
    return (mantissaDecimals - exp).coerceIn(0, 12)
  }
  return text
    .removeSuffix(".0")
    .substringAfter('.', "")
    .length
    .coerceAtMost(12)
}

fun clampStep(
  value: Double,
  min: Double,
  max: Double,
  step: Double,
): Double {
  require(min <= max)
  if (!value.isFinite()) return min
  val clamped = value.coerceIn(min, max)
  if (!step.isFinite() || step <= 0) return clamped
  val snapped = (min + floor((clamped - min) / step + 0.5) * step).coerceIn(min, max)
  val decimals = stepDecimalPlaces(step)
  val factor = 10.0.pow(decimals)
  val rounded = (round(snapped * factor) / factor).coerceIn(min, max)
  return if (rounded == 0.0) 0.0 else rounded
}

@Composable
fun MoleculeAdjustmentSlider(
  label: String,
  value: Double,
  modifier: Modifier = Modifier,
  min: Double = -100.0,
  max: Double = 100.0,
  step: Double = 1.0,
  bipolar: Boolean = true,
  unit: String = "",
  format: ((Double) -> String)? = null,
  onReset: (() -> Unit)? = null,
  onChange: (Double) -> Unit,
) {
  require(min < max && step > 0)

  fun emit(next: Double) {
    val normalized = clampStep(next, min, max, step)
    if (normalized != value) onChange(normalized)
  }

  fun reset() {
    if (onReset != null) onReset() else emit(defaultResetValue(min, bipolar))
  }
  val resetLabel = t("adjustmentSlider.reset.aria", "Reset {{label}}", mapOf("label" to label))
  val sliderLabel = t("adjustmentSlider.aria", "{{label}}", mapOf("label" to label))
  val formatted = format?.invoke(value) ?: defaultFormatter(unit)(value)
  Column(modifier) {
    Row(
      Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
    ) {
      Text(label, Modifier.weight(1f))
      Text(formatted)
      TextButton({ reset() }) { Text(resetLabel) }
    }
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
      if (bipolar && min < 0 && max > 0) {
        val zero = (-min / (max - min)).toFloat()
        Row(Modifier.fillMaxWidth()) {
          Box(Modifier.weight(zero))
          VerticalDivider(Modifier.height(LocalTokens.current.gap))
          Box(Modifier.weight(1f - zero))
        }
      }
      Slider(
        value.toFloat(),
        { emit(it.toDouble()) },
        Modifier
          .fillMaxWidth()
          .semantics { contentDescription = sliderLabel }
          .onPreviewKeyEvent { event ->
            if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
            val delta = keyboardNudge(step, event.isShiftPressed)
            when (event.key) {
              ComposeKey.DirectionUp, ComposeKey.DirectionRight -> emit(value + delta)
              ComposeKey.DirectionDown, ComposeKey.DirectionLeft -> emit(value - delta)
              else -> return@onPreviewKeyEvent false
            }
            true
          }.pointerInput(onReset, value, min, max, bipolar, step) { detectTapGestures(onDoubleTap = { reset() }) },
        valueRange = min.toFloat()..max.toFloat(),
      )
    }
  }
}
