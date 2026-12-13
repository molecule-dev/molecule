package dev.molecule
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp

enum class AccentSide { Left, Top, None }

@Composable
fun MoleculeKpiCard(
  title: String,
  value: String,
  modifier: Modifier = Modifier,
  subtitle: ContentSlot? = null,
  icon: ContentSlot? = null,
  trend: ContentSlot? = null,
  action: ContentSlot? = null,
  accent: AccentSide = AccentSide.None,
  accentColor: Color = MaterialTheme.colorScheme.primary,
  upperLabel: Boolean = false,
  emphasizeValue: Boolean = false,
  hoverLift: Boolean = false,
) {
  val gap = LocalTokens.current.gap
  val interactions = remember { MutableInteractionSource() }
  val hovered by interactions.collectIsHoveredAsState()
  val elevation = if (hoverLift && hovered) CardDefaults.elevatedCardElevation() else CardDefaults.cardElevation()
  Card(modifier.hoverable(interactions, enabled = hoverLift), elevation = elevation) {
    Column(
      Modifier
        .fillMaxWidth()
        .drawWithContent {
          drawContent()
          val stripe = gap.toPx() / 4
          when (accent) {
            AccentSide.Left -> drawRect(accentColor, size = Size(stripe, size.height))
            AccentSide.Top -> drawRect(accentColor, size = Size(size.width, stripe))
            AccentSide.None -> Unit
          }
        }.padding(gap),
      verticalArrangement = Arrangement.spacedBy(gap / 2),
    ) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap / 2), verticalAlignment = Alignment.CenterVertically) {
        icon?.invoke()
        Text(
          if (upperLabel) title.uppercase() else title,
          Modifier.weight(1f),
          style = if (upperLabel) MaterialTheme.typography.labelSmall else MaterialTheme.typography.titleSmall,
        )
        action?.invoke()
      }
      Text(value, style = if (emphasizeValue) MaterialTheme.typography.displaySmall else MaterialTheme.typography.headlineSmall)
      trend?.invoke()
      subtitle?.invoke()
    }
  }
}

@Composable
fun MoleculeKpiCardGrid(
  cards: List<ContentSlot>,
  columns: Int = 4,
  gap: Dp = LocalTokens.current.gap,
) {
  require(columns in 2..6)
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    for (group in cards.chunked(columns)) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
        group.forEach { card -> Column(Modifier.weight(1f)) { card() } }
        repeat(columns - group.size) { Spacer(Modifier.weight(1f)) }
      }
    }
  }
}
