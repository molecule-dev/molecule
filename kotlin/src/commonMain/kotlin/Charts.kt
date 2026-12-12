package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.Dp
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

enum class ChartType { Line, Bar, Area, Scatter, Bubble, Pie, Doughnut, Radar, Polar, Heatmap, Treemap, Funnel, Gauge, Candlestick }

object ChartColorPalettes {
  val default = listOf("#3b82f6", "#ef4444", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#06b6d4", "#f97316")
  val pastel = listOf("#93c5fd", "#fca5a5", "#6ee7b7", "#fcd34d", "#c4b5fd", "#f9a8d4", "#67e8f9", "#fdba74")
  val vivid = listOf("#2563eb", "#dc2626", "#059669", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#ea580c")
  val cool = listOf("#1d4ed8", "#0284c7", "#0891b2", "#0d9488", "#059669", "#4f46e5", "#6366f1", "#3b82f6")
  val warm = listOf("#dc2626", "#ea580c", "#d97706", "#ca8a04", "#e11d48", "#f97316", "#f59e0b", "#ef4444")
  val monochrome = listOf("#111827", "#374151", "#4b5563", "#6b7280", "#9ca3af", "#d1d5db", "#e5e7eb", "#f3f4f6")
  val all: Map<String, List<String>> =
    mapOf(
      "default" to default,
      "pastel" to pastel,
      "vivid" to vivid,
      "cool" to cool,
      "warm" to warm,
      "monochrome" to monochrome,
    )
}

fun chartColor(
  index: Int,
  palette: String = "default",
): String {
  val list = ChartColorPalettes.all[palette] ?: ChartColorPalettes.default
  return list[index.mod(list.size)]
}

fun generateChartColors(
  count: Int,
  palette: String = "default",
): List<String> = List(count.coerceAtLeast(0)) { chartColor(it, palette) }

data class ChartPoint(
  val x: Double,
  val y: Double,
  val radius: Double = 1.0,
  val label: String? = null,
  val color: Color? = null,
) {
  init {
    require(x.isFinite() && y.isFinite() && radius.isFinite() && radius >= 0)
  }
}

data class ChartSeries(
  val id: String,
  val label: String,
  val points: List<ChartPoint>,
  val color: Color? = null,
  val hidden: Boolean = false,
)

data class ChartConfig(
  val type: ChartType,
  val title: String,
  val datasets: List<ChartSeries>,
  val labels: List<String> = emptyList(),
) {
  init {
    require(datasets.map { it.id }.distinct().size == datasets.size)
  }
}

fun interface ChartProvider {
  fun createChart(config: ChartConfig): ChartInstance
}

val chartKey = Key<ChartProvider>("charts")
val composeCharts = ChartProvider { ChartInstance(it) }

fun ChartProvider.createLineChart(
  title: String,
  datasets: List<ChartSeries>,
  labels: List<String> = emptyList(),
) = createChart(ChartConfig(ChartType.Line, title, datasets, labels))

fun ChartProvider.createBarChart(
  title: String,
  datasets: List<ChartSeries>,
  labels: List<String> = emptyList(),
) = createChart(ChartConfig(ChartType.Bar, title, datasets, labels))

fun ChartProvider.createPieChart(
  title: String,
  datasets: List<ChartSeries>,
  labels: List<String> = emptyList(),
) = createChart(ChartConfig(ChartType.Pie, title, datasets, labels))

fun ChartProvider.createDoughnutChart(
  title: String,
  datasets: List<ChartSeries>,
  labels: List<String> = emptyList(),
) = createChart(ChartConfig(ChartType.Doughnut, title, datasets, labels))

fun ChartProvider.createAreaChart(
  title: String,
  datasets: List<ChartSeries>,
  labels: List<String> = emptyList(),
) = createChart(ChartConfig(ChartType.Area, title, datasets, labels))

fun ChartProvider.createScatterChart(
  title: String,
  datasets: List<ChartSeries>,
  labels: List<String> = emptyList(),
) = createChart(ChartConfig(ChartType.Scatter, title, datasets, labels))

fun ChartProvider.createRadarChart(
  title: String,
  datasets: List<ChartSeries>,
  labels: List<String> = emptyList(),
) = createChart(ChartConfig(ChartType.Radar, title, datasets, labels))

class ChartInstance(
  initial: ChartConfig,
) {
  var config by mutableStateOf(initial)
    private set
  var destroyed by mutableStateOf(false)
    private set

  fun update(next: ChartConfig) {
    check(!destroyed)
    config = next
  }

  private fun replace(
    index: Int,
    operation: (ChartSeries) -> ChartSeries,
  ) {
    val data = config.datasets.toMutableList()
    data[index] = operation(data[index])
    update(config.copy(datasets = data))
  }

  fun getVisibleDatasets() = config.datasets.indices.filterNot { config.datasets[it].hidden }

  fun hideDataset(index: Int) = replace(index) { it.copy(hidden = true) }

  fun showDataset(index: Int) = replace(index) { it.copy(hidden = false) }

  fun toggleDataset(index: Int) = replace(index) { it.copy(hidden = !it.hidden) }

  fun setData(
    index: Int,
    points: List<ChartPoint>,
  ) = replace(index) { it.copy(points = points.toList()) }

  fun addDataset(series: ChartSeries) = update(config.copy(datasets = config.datasets + series))

  fun removeDataset(index: Int) = update(config.copy(datasets = config.datasets.toMutableList().apply { removeAt(index) }))

  fun addData(
    label: String,
    values: List<Double>,
  ) {
    require(values.size == config.datasets.size)
    val next =
      config.datasets.mapIndexed { i, series ->
        val x =
          series.points
            .lastOrNull()
            ?.x
            ?.plus(1) ?: 0.0
        series.copy(points = series.points + ChartPoint(x, values[i], label = label))
      }
    update(config.copy(labels = config.labels + label, datasets = next))
  }

  fun removeData(index: Int = (config.datasets.maxOfOrNull { it.points.size } ?: 0) - 1) {
    require(index >= 0)
    val next = config.datasets.map { series -> series.copy(points = series.points.filterIndexed { i, _ -> i != index }) }
    update(config.copy(labels = config.labels.filterIndexed { i, _ -> i != index }, datasets = next))
  }

  fun destroy() {
    destroyed = true
    config = config.copy(datasets = emptyList(), labels = emptyList())
  }
}

data class ChartLegendItem(
  val id: String,
  val label: String,
  val color: Color,
  val value: String? = null,
  val hidden: Boolean = false,
)

@Composable
fun MoleculeChartLegend(
  items: List<ChartLegendItem>,
  vertical: Boolean = false,
  onToggle: ((String) -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  val entries: @Composable () -> Unit = {
    for (item in items) {
      val toggle = if (onToggle == null)Modifier else Modifier.toggleable(!item.hidden, role = Role.Checkbox) { onToggle(item.id) }
      Row(toggle, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
        Box(Modifier.size(gap).background(item.color, CircleShape))
        Text(item.label, textDecoration = if (item.hidden)TextDecoration.LineThrough else null)
        item.value?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
      }
    }
  }
  if (vertical) {
    Column(verticalArrangement = Arrangement.spacedBy(gap)) { entries() }
  } else {
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(gap)) { entries() }
  }
}

@Composable
fun MoleculeChartCard(
  title: String,
  description: String? = null,
  actions: (@Composable () -> Unit)? = null,
  summary: (@Composable () -> Unit)? = null,
  footer: (@Composable () -> Unit)? = null,
  minChartHeight: Dp = LocalTokens.current.control * 3,
  chart: @Composable () -> Unit,
) {
  MoleculeCard {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Text(title, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge)
      actions?.invoke()
    }
    description?.let { Text(it) }
    summary?.invoke()
    Box(Modifier.fillMaxWidth().heightIn(min = minChartHeight)) { chart() }
    footer?.invoke()
  }
}

internal fun chartFractions(points: List<ChartPoint>): List<Float> {
  val max = points.maxOfOrNull { abs(it.y) } ?: return emptyList()
  if (max == 0.0)return List(points.size) { 0f }
  val scaled = points.map { abs(it.y) / max }
  val sum = scaled.sum()
  return scaled.map { (it / sum).toFloat() }
}

@Composable
fun MoleculeChart(
  instance: ChartInstance,
  showLegend: Boolean = true,
  height: Dp = LocalTokens.current.control * 4,
) {
  if (instance.destroyed)return
  val config = instance.config
  val tokens = LocalTokens.current
  val colors = listOf("primary", "success", "warning", "info", "error", "secondary").map(tokens::color)
  val legend = config.datasets.mapIndexed { i, s -> ChartLegendItem(s.id, s.label, s.color ?: colors[i % colors.size], hidden = s.hidden) }
  val visible = instance.getVisibleDatasets()
  val points = visible.flatMap { config.datasets[it].points }
  val description =
    buildString {
      append(config.title)
      for (index in visible) {
        val series = config.datasets[index]
        append(" · " + series.label)
        series.points.forEachIndexed { i, p -> append(" " + (p.label ?: config.labels.getOrNull(i) ?: p.x.toString()) + " = " + p.y) }
      }
    }
  val axis = tokens.color("border")
  val stroke = tokens.gap / 6
  Column(verticalArrangement = Arrangement.spacedBy(tokens.gap)) {
    if (points.isEmpty()) {
      Text(t("charts.empty", "No data"))
    } else {
      Canvas(
        Modifier.fillMaxWidth().height(height).semantics {
          contentDescription =
            description
        },
      ) {
        val line = stroke.toPx()
        val maxY = maxOf(points.maxOf { it.y }, 0.0)
        val minY = minOf(points.minOf { it.y }, 0.0)
        val maxX = points.maxOf { it.x }
        val minX = points.minOf { it.x }

        fun scale(
          v: Double,
          low: Double,
          high: Double,
        ): Float {
          if (low == high)return 0.5f
          val m = maxOf(abs(low), abs(high))
          return ((v / m - low / m) / (high / m - low / m)).toFloat()
        }

        fun y(value: Double) = line + (1 - scale(value, minY, maxY)) * (size.height - 2 * line)

        fun position(p: ChartPoint) = Offset(line + scale(p.x, minX, maxX) * (size.width - 2 * line), y(p.y))
        val radius = size.minDimension / 2 - line
        if (radius <= 0)return@Canvas
        val circular = config.type in listOf(ChartType.Pie, ChartType.Doughnut, ChartType.Radar, ChartType.Polar, ChartType.Gauge)
        if (!circular)drawLine(axis, Offset(0f, y(0.0)), Offset(size.width, y(0.0)), line)
        val maxCount = visible.maxOf { config.datasets[it].points.size }
        val amplitude = points.maxOf { abs(it.y) }.takeIf { it > 0 } ?: 1.0
        visible.forEachIndexed { lane, index ->
          val series = config.datasets[index]
          val data = series.points
          if (data.isEmpty())return@forEachIndexed
          val color = legend[index].color
          when (config.type) {
            ChartType.Line, ChartType.Area -> {
              val path = Path()
              data.forEachIndexed { i, p ->
                val pos = position(p)
                if (i == 0)path.moveTo(pos.x, pos.y) else path.lineTo(pos.x, pos.y)
                drawCircle(p.color ?: color, line, pos)
              }
              drawPath(path, color, style = Stroke(line))
              if (config.type == ChartType.Area) {
                path.lineTo(position(data.last()).x, y(0.0))
                path.lineTo(position(data.first()).x, y(0.0))
                path.close()
                drawPath(path, color.copy(alpha = 0.25f))
              }
            }
            ChartType.Bar, ChartType.Heatmap, ChartType.Treemap, ChartType.Funnel, ChartType.Candlestick -> {
              val slot = size.width / maxCount
              val bar = slot / (visible.size + 1)
              data.forEachIndexed { i, p ->
                val start = Offset(i * slot + (lane + 0.5f) * bar, minOf(y(0.0), y(p.y)))
                drawRect(p.color ?: color, start, Size(bar, abs(y(p.y) - y(0.0))))
              }
            }
            ChartType.Scatter, ChartType.Bubble ->
              data.forEach { p ->
                val r = if (config.type == ChartType.Bubble)sqrt(p.radius).toFloat() else 1f
                drawCircle(p.color ?: color, minOf(radius, line * 2 * r), position(p))
              }
            ChartType.Radar -> {
              val path = Path()
              data.forEachIndexed { i, p ->
                val angle = 2 * PI * i / data.size - PI / 2
                val unit = Offset(cos(angle).toFloat(), sin(angle).toFloat())
                if (lane == 0)drawLine(axis, center, center + unit * radius, line)
                val point = center + unit * (radius * (abs(p.y) / amplitude).toFloat())
                if (i == 0)path.moveTo(point.x, point.y) else path.lineTo(point.x, point.y)
                drawCircle(p.color ?: color, line, point)
              }
              path.close()
              drawPath(path, color, style = Stroke(line))
            }
            else -> {
              val hole = if (config.type == ChartType.Doughnut)radius / 2 else 0f
              val width = (radius - hole) / visible.size
              val inner = hole + lane * width
              var angle = -90f
              val fractions = chartFractions(data)
              data.forEachIndexed { i, p ->
                val polar = config.type == ChartType.Polar
                val sweep = if (polar)360f / data.size else 360f * fractions[i]
                val band = if (polar)width * (abs(p.y) / amplitude).toFloat() else width
                val r = inner + band / 2
                if (band > 0 && sweep > 0) {
                  drawArc(
                    p.color ?: colors[i % colors.size],
                    angle,
                    sweep,
                    false,
                    center - Offset(r, r),
                    Size(2 * r, 2 * r),
                    style = Stroke(band),
                  )
                }
                angle += sweep
              }
            }
          }
        }
      }
    }
    if (showLegend)MoleculeChartLegend(legend) { id -> instance.toggleDataset(config.datasets.indexOfFirst { it.id == id }) }
  }
}
