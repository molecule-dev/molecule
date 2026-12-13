package dev.molecule
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import kotlin.math.roundToLong

enum class TraceStatus { Ok, Error, Pending }

data class TraceSpan(
  val id: String,
  val name: String,
  val startTime: Double,
  val duration: Double,
  val parentId: String? = null,
  val service: String? = null,
  val status: TraceStatus? = null,
)

data class TraceRow(
  val span: TraceSpan,
  val depth: Int,
  val startFraction: Double,
  val widthFraction: Double,
)

data class TraceLayout(
  val rows: List<TraceRow>,
  val start: Double,
  val end: Double,
  val duration: Double,
)

fun layoutSpans(
  spans: List<TraceSpan>,
  rootSpanId: String? = null,
): TraceLayout {
  val index = spans.associateBy { it.id }
  val children = spans.sortedBy { it.startTime }.groupBy { span -> span.parentId?.takeIf { it in index } }
  val roots = index[rootSpanId]?.let { listOf(it) } ?: children[null].orEmpty()
  val stack = ArrayDeque(roots.asReversed().map { it to 0 })
  val ordered = mutableListOf<Pair<TraceSpan, Int>>()
  val seen = mutableSetOf<String>()
  while (stack.isNotEmpty()) {
    val (span, depth) = stack.removeLast()
    if (!seen.add(span.id)) continue
    ordered.add(span to depth)
    for (child in children[span.id].orEmpty().asReversed()) stack.addLast(child to depth + 1)
  }
  if (ordered.isEmpty()) return TraceLayout(emptyList(), 0.0, 0.0, 1.0)
  val start = ordered.minOf { it.first.startTime }
  val end = ordered.maxOf { it.first.startTime + it.first.duration.coerceAtLeast(0.0) }
  val duration = (end - start).takeIf { it > 0 } ?: 1.0
  val rows =
    ordered.map { (span, depth) ->
      TraceRow(span, depth, (span.startTime - start) / duration, span.duration.coerceAtLeast(0.0) / duration)
    }
  return TraceLayout(rows, start, end, duration)
}

private val servicePalette =
  listOf(
    0xff3b82f6,
    0xff8b5cf6,
    0xffec4899,
    0xfff97316,
    0xffeab308,
    0xff22c55e,
    0xff06b6d4,
    0xff0ea5e9,
    0xffef4444,
    0xff14b8a6,
    0xffa855f7,
    0xfff43f5e,
  )

fun serviceColor(service: String): Color {
  val hash = service.fold(0u) { value, c -> value * 31u + c.code.toUInt() }
  return Color(servicePalette[(hash % servicePalette.size.toUInt()).toInt()])
}

@Composable
private fun traceDuration(value: Double): String {
  val (unit, amount) =
    when {
      !value.isFinite() || value < 0 -> "ms" to 0.0
      value < 1 -> "us" to (value * 1000).roundToLong().toDouble()
      value < 1000 -> "ms" to (value * 100).roundToLong() / 100.0
      else -> "s" to (value / 100).roundToLong() / 10.0
    }
  val number = localizedNumber(amount, null, LocalStrings.current.language, false)
  val suffix = if (unit == "us") "µs" else unit
  return t("traceWaterfall.duration.$unit", "{{value}}$suffix", mapOf("value" to number))
}

@Composable
fun MoleculeTraceWaterfall(
  spans: List<TraceSpan>,
  rootSpanId: String? = null,
  selectedSpanId: String? = null,
  emptyState: ContentSlot? = null,
  onSpanClick: ((TraceSpan) -> Unit)? = null,
) {
  val layout = layoutSpans(spans, rootSpanId)
  if (layout.rows.isEmpty()) {
    if (emptyState == null) Text(t("traceWaterfall.empty", "No spans to display.")) else emptyState()
    return
  }
  val colors = MaterialTheme.colorScheme
  val gap = LocalTokens.current.gap
  val label = t("traceWaterfall.aria", "Distributed trace waterfall")
  Column(Modifier.semantics { contentDescription = label }, verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    Text(t("traceWaterfall.total", "Total: {{duration}}", mapOf("duration" to traceDuration(layout.duration))))
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
      for (i in 0..4) Text(traceDuration(layout.duration * i / 4), style = MaterialTheme.typography.labelSmall)
    }
    for (row in layout.rows) {
      val span = row.span
      val duration = traceDuration(span.duration)
      val active = span.id == selectedSpanId
      val aria =
        t(
          "traceWaterfall.row.aria",
          "{{service}} · {{name}} · {{duration}}",
          mapOf("name" to span.name, "service" to span.service.orEmpty(), "duration" to duration),
        )
      val color =
        when (span.status) {
          TraceStatus.Error -> colors.error
          TraceStatus.Ok -> colors.primary
          TraceStatus.Pending -> colors.tertiary
          null -> colors.secondary
        }
      val interaction = if (onSpanClick != null) Modifier.clickable { onSpanClick(span) } else Modifier
      Column(
        Modifier.fillMaxWidth().background(if (active) colors.secondaryContainer else colors.surface).then(interaction).semantics {
          selected = active
          contentDescription = aria
        },
      ) {
        Row(
          Modifier.padding(start = gap * row.depth.coerceAtMost(8)),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement =
            Arrangement.spacedBy(gap / 2),
        ) {
          span.service?.let {
            Box(Modifier.size(gap / 2).background(serviceColor(it)))
            Text(it)
          }
          Text(span.name, Modifier.weight(1f))
          Text(duration)
        }
        Canvas(Modifier.fillMaxWidth().height(gap / 2)) {
          drawRect(
            color,
            Offset(size.width * row.startFraction.toFloat(), 0f),
            Size((size.width * row.widthFraction.toFloat()).coerceAtLeast(1f), size.height),
          )
        }
      }
    }
  }
}
