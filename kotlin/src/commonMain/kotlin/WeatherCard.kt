package dev.molecule
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlin.math.roundToInt

enum class WeatherAlert { Watch, Warning, Emergency }

data class WeatherPoint(
  val hour: String,
  val temperature: Double,
)

@Composable
fun MoleculeWeatherCard(
  locationName: String,
  temperature: Double,
  region: String? = null,
  unit: String = "°F",
  condition: String? = null,
  conditionIcon: String = "partly_cloudy_day",
  alertLevel: WeatherAlert? = null,
  alertLabel: ContentSlot? = null,
  updatedLabel: ContentSlot? = null,
  eyebrow: ContentSlot? = null,
  feelsLikeLabel: ContentSlot? = null,
  highLowLabel: ContentSlot? = null,
  trace: List<WeatherPoint> = emptyList(),
) {
  val colors = MaterialTheme.colorScheme
  val gap = LocalTokens.current.gap
  val glyphs by produceState<GlyphSet?>(null) { value = SymbolFace.Material.load() }
  Surface(shape = MaterialTheme.shapes.large, contentColor = colors.onPrimaryContainer) {
    Column(
      Modifier.fillMaxWidth().background(Brush.verticalGradient(listOf(colors.primaryContainer, colors.surface))).padding(gap),
      verticalArrangement =
        Arrangement.spacedBy(gap / 2),
    ) {
      eyebrow?.invoke()
      Text(locationName, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
      region?.let { Text(it) }
      if (alertLevel != null) {
        val tone =
          when (alertLevel) {
            WeatherAlert.Watch -> colors.secondaryContainer
            WeatherAlert.Warning -> colors.errorContainer
            WeatherAlert.Emergency -> colors.error
          }
        Surface(shape = MaterialTheme.shapes.small, color = tone) {
          Box(Modifier.padding(gap / 2)) {
            if (alertLabel != null) alertLabel() else Text(t("weatherCard." + alertLevel.name.lowercase(), alertLevel.name.lowercase()))
          }
        }
      }
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap)) {
        Text("${temperature.roundToInt()}$unit", style = MaterialTheme.typography.displaySmall)
        highLowLabel?.invoke()
      }
      if (condition != null) {
        Surface(shape = MaterialTheme.shapes.medium, color = colors.surfaceVariant) {
          Row(
            Modifier.padding(gap / 2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement =
              Arrangement.spacedBy(gap / 2),
          ) {
            glyphs?.let { MoleculeGlyph(it, conditionIcon) }
            Text(condition)
          }
        }
      }
      feelsLikeLabel?.invoke()
      val samples = trace.filter { it.temperature.isFinite() }
      if (samples.size >= 2) {
        val description = samples.joinToString(", ") { "${it.hour} ${it.temperature.roundToInt()}$unit" }
        val low = samples.minOf { it.temperature }
        val range = (samples.maxOf { it.temperature } - low).takeIf { it > 0 } ?: 1.0
        Canvas(Modifier.fillMaxWidth().height(gap * 5).semantics { contentDescription = description }) {
          val line = Path()
          samples.forEachIndexed { i, p ->
            val x = size.width * i / samples.lastIndex
            val y = size.height * (0.9f - 0.85f * ((p.temperature - low) / range).toFloat())
            if (i == 0) line.moveTo(x, y) else line.lineTo(x, y)
          }
          drawPath(line, colors.primary, style = Stroke(gap.toPx() / 8))
          line.lineTo(size.width, size.height)
          line.lineTo(0f, size.height)
          line.close()
          drawPath(line, Brush.verticalGradient(listOf(colors.primary.copy(alpha = 0.35f), colors.primary.copy(alpha = 0f))))
        }
      }
      updatedLabel?.invoke()
    }
  }
}
