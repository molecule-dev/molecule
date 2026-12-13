package dev.molecule

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.LocalDate
import kotlinx.datetime.isoDayNumber
import kotlinx.datetime.plus

enum class StudyGrade(
  val tone: Tone,
) {
  Again(Tone.Error),
  Hard(Tone.Warning),
  Good(Tone.Primary),
  Easy(Tone.Success),
}

@Composable
fun MoleculeFlashcardCard(
  front: @Composable () -> Unit,
  back: @Composable () -> Unit,
  onGrade: ((StudyGrade) -> Unit)? = null,
  progress: (@Composable () -> Unit)? = null,
  defaultRevealed: Boolean = false,
) {
  var revealed by remember { mutableStateOf(defaultRevealed) }
  MoleculeCard {
    progress?.invoke()
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { if (revealed)back() else front() }
    if (!revealed) {
      MoleculeButton(t("flashcard.reveal", "Show answer")) { revealed = true }
    } else {
      Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
        for (grade in StudyGrade.entries) {
          OutlinedButton({
            revealed = false
            onGrade?.invoke(grade)
          }) {
            Text(t("flashcard." + grade.name.lowercase(), grade.name), color = LocalTokens.current.color(grade.tone.key))
          }
        }
      }
    }
  }
}

data class StreakDay(
  val date: LocalDate,
  val count: Int,
)

@Composable
fun MoleculeHabitStreakCard(
  name: String,
  currentStreak: Int,
  bestStreak: Int? = null,
  totalCompletions: Int? = null,
  heatmap: List<StreakDay> = emptyList(),
  heatmapDays: Int = 30,
  icon: (@Composable () -> Unit)? = null,
) {
  val days = heatmap.takeLast(heatmapDays.coerceAtLeast(0))
  val max = days.maxOfOrNull { it.count }?.coerceAtLeast(1) ?: 1
  val gap = LocalTokens.current.gap
  MoleculeCard {
    Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
      icon?.invoke()
      Text(name, style = MaterialTheme.typography.titleLarge)
    }
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(gap)) {
      Text("$currentStreak " + t("habit.currentStreak", "day streak"))
      bestStreak?.let { Text("$it " + t("habit.bestStreak", "best")) }
      totalCompletions?.let { Text("$it " + t("habit.total", "total")) }
    }
    if (days.isNotEmpty()) {
      val label = t("habit.aria.recentActivity", "Recent activity")
      Row(
        Modifier.horizontalScroll(rememberScrollState()).semantics {
          contentDescription = label
        },
        horizontalArrangement = Arrangement.spacedBy(gap / 4),
      ) {
        for (day in days) {
          val tooltip =
            t("habit.cell.tooltip", "{{date}}: {{count}}", mapOf("date" to day.date.toString(), "count" to day.count.toString()))
          val color =
            lerp(
              MaterialTheme.colorScheme.surfaceVariant,
              MaterialTheme.colorScheme.primary,
              day.count.coerceAtLeast(0).toFloat() / max,
            )
          Box(Modifier.size(gap).background(color, MaterialTheme.shapes.extraSmall).semantics { contentDescription = tooltip })
        }
      }
    }
  }
}

data class HeatmapDay(
  val date: LocalDate,
  val value: Double,
  val payload: Any? = null,
)

data class HeatmapCell(
  val date: LocalDate,
  val value: Double,
  val bucket: Int,
  val payload: Any?,
)

fun quantileThresholds(values: List<Double>): List<Double> {
  if (values.isEmpty())return List(4) { 1.0 }
  val sorted = values.sorted()
  return (1..4).map { sorted[(it.toLong() * sorted.size / 5).toInt()] }
}

fun heatmapBucket(
  value: Double,
  thresholds: List<Double>,
): Int =
  when {
    value <= 0 -> 0
    value <= thresholds[0] -> 1
    value <= thresholds[1] -> 2
    value <= thresholds[2] -> 3
    else -> 4
  }

fun heatmapWeeks(
  data: List<HeatmapDay>,
  start: LocalDate,
  end: LocalDate,
  weekStartsOn: Int = 0,
): List<List<HeatmapCell?>> {
  require(weekStartsOn in 0..1)
  if (start > end)return emptyList()
  val thresholds = quantileThresholds(data.map { it.value }.filter { it > 0 && it.isFinite() })
  val lookup = data.associateBy { it.date }
  val cells = mutableListOf<HeatmapCell?>()
  repeat((start.dayOfWeek.isoDayNumber - weekStartsOn + 7) % 7) { cells.add(null) }
  var date = start
  while (true) {
    val day = lookup[date]
    val value = day?.value?.takeIf { it.isFinite() } ?: 0.0
    cells.add(HeatmapCell(date, value, heatmapBucket(value, thresholds), day?.payload))
    if (date == end)break
    date = date.plus(1, DateTimeUnit.DAY)
  }
  while (cells.size % 7 != 0)cells.add(null)
  return cells.chunked(7)
}

@Composable
fun MoleculeHeatmap(
  data: List<HeatmapDay>,
  start: LocalDate,
  end: LocalDate,
  weekStartsOn: Int = 0,
  cellSize: Dp = LocalTokens.current.gap,
  gap: Dp = LocalTokens.current.gap / 4,
  colorScale: List<Color>? = null,
  showMonthLabels: Boolean = true,
  showWeekdayLabels: Boolean = false,
  ariaLabel: String? = null,
  onCellClick: ((HeatmapCell) -> Unit)? = null,
  onCellHover: ((HeatmapCell) -> Unit)? = null,
  tooltipFormatter: ((HeatmapCell) -> String)? = null,
) {
  val weeks = remember(data, start, end, weekStartsOn) { heatmapWeeks(data, start, end, weekStartsOn) }
  val label = ariaLabel ?: t("heatmap.aria.grid", "Activity heatmap")
  val colors = colorScale ?: List(5) { lerp(MaterialTheme.colorScheme.surfaceVariant, MaterialTheme.colorScheme.primary, it / 4f) }
  require(colors.isNotEmpty())
  val months = listOf("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
  val weekdays = listOf("Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat")
  var hovered by remember(weeks) { mutableStateOf<String?>(null) }
  Column {
    Row(
      Modifier.horizontalScroll(rememberScrollState()).semantics {
        contentDescription = label
      },
      horizontalArrangement = Arrangement.spacedBy(gap),
    ) {
      if (showWeekdayLabels) {
        Column(verticalArrangement = Arrangement.spacedBy(gap)) {
          if (showMonthLabels)Spacer(Modifier.height(cellSize))
          repeat(7) { idx ->
            val day = weekdays[(idx + weekStartsOn) % 7]
            Text(t("heatmap.weekday." + day.lowercase(), day), Modifier.height(cellSize), style = MaterialTheme.typography.labelSmall)
          }
        }
      }
      weeks.forEachIndexed { index, week ->
        Column(Modifier.width(cellSize), verticalArrangement = Arrangement.spacedBy(gap)) {
          if (showMonthLabels) {
            val date = week.filterNotNull().firstOrNull { it.date.day == 1 || index == 0 }?.date
            Box(Modifier.height(cellSize)) {
              if (date != null) {
                val m = months[date.month.ordinal]
                Text(
                  t("heatmap.month." + m.lowercase(), m),
                  Modifier.wrapContentWidth(unbounded = true, align = Alignment.Start),
                  style = MaterialTheme.typography.labelSmall,
                )
              }
            }
          }
          for (cell in week) {
            if (cell == null) {
              Spacer(Modifier.size(cellSize))
              continue
            }
            val source = remember(cell.date) { MutableInteractionSource() }
            val over by source.collectIsHoveredAsState()
            val desc =
              tooltipFormatter?.invoke(cell) ?: t(
                "heatmap.cell.tooltip",
                "{{date}}: {{value}}",
                mapOf("date" to cell.date.toString(), "value" to cell.value.toString().removeSuffix(".0")),
              )
            LaunchedEffect(over, desc) {
              if (over) {
                hovered = desc
                onCellHover?.invoke(cell)
              } else if (hovered == desc) {
                hovered = null
              }
            }
            val click = if (onCellClick == null)Modifier else Modifier.clickable { onCellClick(cell) }
            Box(
              Modifier
                .size(cellSize)
                .background(colors[cell.bucket.coerceAtMost(colors.lastIndex)], MaterialTheme.shapes.extraSmall)
                .semantics { contentDescription = desc }
                .hoverable(source)
                .then(click),
            )
          }
        }
      }
    }
    hovered?.let { Text(it) }
  }
}
