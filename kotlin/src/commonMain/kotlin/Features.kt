package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import kotlin.math.max
import kotlin.math.min

fun plot(values: List<Double>): List<Offset> {
  require(values.all { it.isFinite() })
  if (values.isEmpty()) return emptyList()
  val low = min(0.0, values.min())
  val high = max(0.0, values.max())
  return values.mapIndexed { index, value ->
    Offset(index.toFloat() / max(1, values.lastIndex), if (high == low) 0.5f else ((high - value) / (high - low)).toFloat())
  }
}

@Composable
fun MoleculeLineChart(
  label: String,
  values: List<Double>,
) {
  val points = plot(values)
  val color = MaterialTheme.colorScheme.primary
  val tokens = LocalTokens.current
  val description = label + " " + values.joinToString()
  Canvas(Modifier.fillMaxWidth().height(tokens.control * 3).semantics { contentDescription = description }) {
    val margin = tokens.gap.toPx()
    val pixels = points.map { Offset(margin + it.x * (size.width - 2 * margin), margin + it.y * (size.height - 2 * margin)) }
    pixels.zipWithNext { a, b -> drawLine(color, a, b, margin / 8) }
    pixels.forEach { drawCircle(color, margin / 4, it) }
  }
}

data class BoardCard(
  val id: String,
  val title: String,
)

data class Lane(
  val id: String,
  val title: String,
  val cards: List<BoardCard>,
  val limit: Int? = null,
)

fun List<Lane>.move(
  id: String,
  destination: String,
  index: Int,
): List<Lane> {
  val item = flatMap { it.cards }.single { it.id == id }
  val target = single { it.id == destination }
  return map { lane ->
    val remaining = lane.cards.filterNot { it.id == id }.toMutableList()
    if (lane.id == target.id) {
      require(lane.limit == null || remaining.size < lane.limit)
      remaining.add(index, item)
    }
    lane.copy(cards = remaining)
  }
}

@Composable
fun MoleculeKanban(
  lanes: List<Lane>,
  change: (List<Lane>) -> Unit,
) {
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    lanes.forEach { lane ->
      MoleculeCard {
        Text(lane.title, style = MaterialTheme.typography.titleMedium)
        val available = lanes.filter { it.id != lane.id && (it.limit == null || it.cards.size < it.limit) }
        lane.cards.forEach { card ->
          MoleculeSelect(card.title, available.map { it.title }) { index ->
            val target = available[index]
            change(lanes.move(card.id, target.id, target.cards.size))
          }
        }
      }
    }
  }
}

fun inlineMarkdown(source: String) =
  buildAnnotatedString {
    var offset = 0
    Regex("\\*\\*([^*]+)\\*\\*|`([^`]+)`").findAll(source).forEach { match ->
      append(source.substring(offset, match.range.first))
      val code = match.value.startsWith('`')
      withStyle(if (code) SpanStyle(fontFamily = FontFamily.Monospace) else SpanStyle(fontWeight = FontWeight.Bold)) {
        append(match.groupValues[if (code) 2 else 1])
      }
      offset = match.range.last + 1
    }
    append(source.substring(offset))
  }

@Composable
fun MoleculeMarkdown(source: String) {
  Column {
    source.lineSequence().forEach { line ->
      val heading = line.startsWith("# ")
      val text =
        if (heading) {
          line.drop(2)
        } else if (line.startsWith("- ")) {
          "• " + line.drop(2)
        } else {
          line
        }
      Text(inlineMarkdown(text), style = if (heading) MaterialTheme.typography.headlineSmall else MaterialTheme.typography.bodyMedium)
    }
  }
}

@Composable
fun MoleculeEditor(
  value: String,
  onChange: (String) -> Unit,
) {
  var preview by remember { mutableStateOf(false) }
  Column {
    Row {
      TextButton(onClick = { preview = !preview }) {
        Text(if (preview) t("common.edit", "Edit") else t("common.preview", "Preview"))
      }
    }
    if (preview) {
      MoleculeMarkdown(value)
    } else {
      androidx.compose.material3.OutlinedTextField(
        value,
        onChange,
        Modifier.fillMaxWidth(),
        label = { Text(t("editor.content", "Content")) },
        textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = moleculeFont(FontRole.Mono)),
      )
    }
  }
}
