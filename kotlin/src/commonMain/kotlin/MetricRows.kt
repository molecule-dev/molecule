package dev.molecule
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp

data class ColorSwatch(
  val value: String,
  val color: Color,
  val label: String = value,
)

@Composable
fun MoleculeColorSwatchPicker(
  swatches: List<ColorSwatch>,
  value: String,
  onChange: (String) -> Unit,
  size: Dp = LocalTokens.current.control,
  gap: Dp = LocalTokens.current.gap / 2,
  preview: ContentSlot? = null,
  label: String? = null,
) {
  val colors = MaterialTheme.colorScheme
  Row(horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
    FlowRow(
      modifier =
        Modifier.weight(1f).selectableGroup().semantics {
          if (label !=
            null
          ) {
            contentDescription = label
          }
        },
      horizontalArrangement = Arrangement.spacedBy(gap),
      verticalArrangement = Arrangement.spacedBy(gap),
    ) {
      for (swatch in swatches) {
        val active = swatch.value == value
        Box(
          Modifier
            .size(size)
            .selectable(active, role = Role.RadioButton) {
              onChange(swatch.value)
            }.semantics { contentDescription = swatch.label }
            .border(
              if (active) {
                gap /
                  2
              } else {
                gap / 8
              },
              if (active)colors.primary else colors.outline,
              CircleShape,
            ).padding(gap)
            .background(swatch.color, CircleShape),
        )
      }
    }
    preview?.invoke()
  }
}

data class HeroMetricTrend(
  val direction: Trend,
  val delta: String,
)

@Composable
fun MoleculeHeroMetricTrendChip(trend: HeroMetricTrend) {
  MoleculeStatusBadge("${trend.direction.arrow} ${trend.delta}", trend.direction.tone)
}

@Composable
fun MoleculeHeroMetricCard(
  title: String,
  value: String,
  unit: ContentSlot? = null,
  trend: HeroMetricTrend? = null,
  subtitle: ContentSlot? = null,
  progressRing: ContentSlot? = null,
  icon: ContentSlot? = null,
  accent: Color = MaterialTheme.colorScheme.primary,
  onClick: (() -> Unit)? = null,
  loading: Boolean = false,
) {
  val gap = LocalTokens.current.gap
  val active = if (onClick == null)Modifier else Modifier.clickable(role = Role.Button, onClick = onClick)
  Card(Modifier.fillMaxWidth().then(active)) {
    Row(Modifier.padding(gap), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap)) {
      Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        Text(title, style = MaterialTheme.typography.titleMedium)
        if (loading) {
          Text(t("hero-metric-card.loading", "Loading metric…"))
          LinearProgressIndicator(color = accent)
        } else {
          FlowRow(horizontalArrangement = Arrangement.spacedBy(gap)) {
            Text(value, style = MaterialTheme.typography.headlineLarge, color = accent)
            unit?.invoke()
            trend?.let { MoleculeHeroMetricTrendChip(it) }
          }
          subtitle?.invoke()
        }
      }
      (progressRing ?: icon)?.invoke()
    }
  }
}

internal expect fun localizedTickerPercent(
  amount: Double,
  locale: String,
): String

@Composable
fun MoleculeTickerRow(
  symbol: String,
  price: String,
  name: String? = null,
  icon: ContentSlot? = null,
  changePct: Double? = null,
  changeDisplay: ContentSlot? = null,
  sparkline: ContentSlot? = null,
  meta: ContentSlot? = null,
  locale: String = LocalStrings.current.language,
  onClick: (() -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  val amount = changePct?.takeIf { it.isFinite() }
  val action = if (onClick == null)Modifier else Modifier.clickable(role = Role.Button, onClick = onClick)
  Row(
    Modifier.fillMaxWidth().then(action).padding(gap),
    horizontalArrangement = Arrangement.spacedBy(gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    icon?.invoke()
    Column(Modifier.weight(1f)) {
      Text(symbol, style = MaterialTheme.typography.titleMedium)
      if (name != null) Text(name, style = MaterialTheme.typography.labelSmall)
    }
    sparkline?.invoke()
    Column(horizontalAlignment = Alignment.End) {
      Text(price, style = MaterialTheme.typography.titleMedium)
      if (amount != null || changeDisplay != null) {
        val trend =
          when {
            amount == null || amount == 0.0 -> Trend.Flat
            amount > 0 -> Trend.Up
            else -> Trend.Down
          }
        val label =
          when (trend) {
            Trend.Up -> t("tickerRow.change.up", "Up")
            Trend.Down -> t("tickerRow.change.down", "Down")
            Trend.Flat -> t("tickerRow.change.flat", "Unchanged")
          }
        val color = LocalTokens.current.color(trend.tone.key)
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text(trend.arrow, Modifier.semantics { contentDescription = label }, color = color)
          if (changeDisplay != null)changeDisplay() else Text(localizedTickerPercent(requireNotNull(amount), locale), color = color)
        }
      }
      meta?.invoke()
    }
  }
}
