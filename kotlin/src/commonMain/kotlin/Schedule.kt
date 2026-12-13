package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import kotlinx.datetime.LocalDate
import kotlin.math.roundToInt

data class ScheduleEvent(
  val id: String,
  val weekday: Int,
  val start: Int,
  val end: Int,
  val title: String,
  val subtitle: String? = null,
  val meta: String? = null,
  val accent: Color? = null,
) {
  init {
    require(weekday in 0..6 && start in 0..1439 && end in start + 1..1440)
  }
}

data class ScheduleSlot(
  val weekday: Int,
  val start: Int,
)

data class EventLane(
  val event: ScheduleEvent,
  val lane: Int,
  val lanes: Int,
)

fun assignLanes(events: List<ScheduleEvent>): List<EventLane> {
  val result = arrayOfNulls<EventLane>(events.size)
  for (day in events.withIndex().groupBy { it.value.weekday }.values) {
    val group = mutableListOf<Pair<Int, Int>>()
    val ends = mutableListOf<Int>()

    fun finish() {
      for ((index, lane) in group) result[index] = EventLane(events[index], lane, ends.size)
      group.clear()
      ends.clear()
    }
    for ((index, event) in day.sortedWith(compareBy({ it.value.start }, { it.value.end }))) {
      if (ends.all { it <= event.start }) finish()
      val lane = ends.indexOfFirst { it <= event.start }.let { if (it < 0) ends.size else it }
      if (lane == ends.size) ends.add(event.end) else ends[lane] = event.end
      group.add(index to lane)
    }
    finish()
  }
  return result.map { checkNotNull(it) }
}

fun clockLabel(minutes: Int): String {
  val safe = minutes.coerceAtLeast(0)
  return (safe / 60).toString().padStart(2, '0') + ":" + (safe % 60).toString().padStart(2, '0')
}

fun dayHourLabel(
  hour: Double,
  am: String = "AM",
  pm: String = "PM",
): String {
  if (!hour.isFinite()) return ""
  val total = (60 * hour.coerceAtLeast(0.0)).roundToInt()
  val h = total / 60
  val minutes = if (total % 60 == 0) "" else ":" + (total % 60).toString().padStart(2, '0')
  return "${(h + 11) % 12 + 1}$minutes ${if (h >= 12)pm else am}"
}

@Composable
private fun ScheduleAxis(
  start: Int,
  end: Int,
  cell: Dp,
  label: (Int) -> String,
) {
  Box(Modifier.width(LocalTokens.current.control * 2).height(cell * ((end - start) / 60f))) {
    for (tick in ((start + 59) / 60) * 60 until end step 60) {
      Text(label(tick), Modifier.offset(y = cell * ((tick - start) / 60f)), style = MaterialTheme.typography.labelMedium)
    }
  }
}

@Composable
private fun ScheduleColumn(
  events: List<ScheduleEvent>,
  day: Int,
  weekday: String,
  start: Int,
  end: Int,
  cell: Dp,
  modifier: Modifier,
  onSlot: ((ScheduleSlot) -> Unit)?,
  onEvent: ((ScheduleEvent) -> Unit)?,
  dayLabel: ((Int) -> String)? = null,
  canClick: (ScheduleEvent) -> Boolean = { true },
) {
  val tokens = LocalTokens.current
  BoxWithConstraints(modifier.height(cell * ((end - start) / 60f)).clipToBounds()) {
    val width = maxWidth
    for (tick in ((start + 59) / 60) * 60 until end step 60) {
      val offset = cell * ((tick - start) / 60f)
      HorizontalDivider(Modifier.offset(y = offset))
      if (onSlot != null) {
        val label =
          t("classSchedule.aria.slot", "Empty slot, {{weekday}} {{time}}", mapOf("weekday" to weekday, "time" to clockLabel(tick)))
        Box(
          Modifier
            .offset(y = offset)
            .fillMaxWidth()
            .height(cell)
            .semantics {
              contentDescription = label
            }.clickable { onSlot(ScheduleSlot(day, tick)) },
        )
      }
    }
    val visible = events.filter { it.weekday == day && it.start < end && it.end > start }
    assignLanes(visible).forEach { (event, lane, count) ->
      val from = maxOf(start, event.start)
      val until = minOf(end, event.end)
      val label =
        if (dayLabel != null) {
          t(
            "dayTimeline.event",
            "{{title}} from {{start}} to {{end}}",
            mapOf("title" to event.title, "start" to dayLabel(event.start), "end" to dayLabel(event.end)),
          )
        } else {
          t(
            "classSchedule.aria.event",
            "{{weekday}} {{start}} – {{end}}",
            mapOf("weekday" to weekday, "start" to clockLabel(event.start), "end" to clockLabel(event.end)),
          )
        }
      val tap = if (onEvent != null && canClick(event)) Modifier.clickable { onEvent(event) } else Modifier
      Surface(
        Modifier
          .offset(x = width / count * lane, y = cell * ((from - start) / 60f))
          .width(width / count)
          .height(cell * ((until - from) / 60f))
          .semantics(mergeDescendants = true) { contentDescription = label }
          .then(tap),
        shape = MaterialTheme.shapes.small,
        color = event.accent ?: MaterialTheme.colorScheme.secondaryContainer,
      ) {
        Column(Modifier.padding(horizontal = tokens.gap / 2)) {
          Text(event.title, style = MaterialTheme.typography.labelLarge)
          event.subtitle?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
          event.meta?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        }
      }
    }
  }
}

@Composable
fun MoleculeClassSchedule(
  events: List<ScheduleEvent>,
  weekStartsOn: Int = 1,
  startHour: Int = 8,
  endHour: Int = 18,
  cellHeight: Dp = LocalTokens.current.control + LocalTokens.current.gap,
  showWeekendCols: Boolean = true,
  locale: String = LocalStrings.current.language,
  onEventClick: ((ScheduleEvent) -> Unit)? = null,
  onSlotClick: ((ScheduleSlot) -> Unit)? = null,
) {
  require(weekStartsOn in 0..6 && startHour in 0..23 && endHour in startHour + 1..24 && cellHeight.value > 0)
  val weekdays = List(7) { (it + weekStartsOn) % 7 }.filter { showWeekendCols || it in 1..5 }
  val tokens = LocalTokens.current
  val region = t("classSchedule.aria.region", "Weekly class schedule")
  Row(Modifier.semantics { contentDescription = region }.horizontalScroll(rememberScrollState()).verticalScroll(rememberScrollState())) {
    Column {
      Box(Modifier.height(tokens.control))
      ScheduleAxis(startHour * 60, endHour * 60, cellHeight, ::clockLabel)
    }
    for (day in weekdays) {
      val label = remember(day, locale) { shortWeekday(LocalDate(1970, 1, 4 + day), locale) }
      Column {
        Text(label, Modifier.height(tokens.control), style = MaterialTheme.typography.titleMedium)
        ScheduleColumn(
          events,
          day,
          label,
          startHour * 60,
          endHour * 60,
          cellHeight,
          Modifier.width(tokens.control * 4),
          onSlotClick,
          onEventClick,
        )
      }
    }
  }
}

internal expect fun shortWeekday(
  date: LocalDate,
  locale: String,
): String

data class DayEvent(
  val id: String,
  val title: String,
  val startHour: Double,
  val endHour: Double,
  val subtitle: String? = null,
  val accent: Color? = null,
  val onClick: (() -> Unit)? = null,
) {
  fun asSchedule(): ScheduleEvent {
    require(startHour.isFinite() && endHour.isFinite() && startHour >= 0 && startHour < 24)
    val start = (startHour * 60).roundToInt().coerceAtMost(1439)
    return ScheduleEvent(id, 0, start, maxOf(start + 15, (endHour * 60).roundToInt()).coerceAtMost(1440), title, subtitle, accent = accent)
  }
}

@Composable
fun MoleculeDayTimeline(
  events: List<DayEvent>,
  startHour: Double = 0.0,
  endHour: Double = 24.0,
  heightPerHour: Dp = LocalTokens.current.control + LocalTokens.current.gap,
  showAxisLabels: Boolean = true,
) {
  require(startHour.isFinite() && endHour.isFinite() && heightPerHour.value > 0)
  val start = (startHour.coerceIn(0.0, 23.0) * 60).roundToInt()
  val end = (endHour * 60).roundToInt().coerceIn(start + 60, 1440)
  val index = events.associateBy { it.id }
  require(index.size == events.size)
  val am = t("dayTimeline.am", "AM")
  val pm = t("dayTimeline.pm", "PM")
  val label = { minute: Int -> dayHourLabel(minute / 60.0, am, pm) }
  val group = t("dayTimeline.group", "Day timeline")
  Row(Modifier.semantics { contentDescription = group }.fillMaxWidth().verticalScroll(rememberScrollState())) {
    if (showAxisLabels) ScheduleAxis(start, end, heightPerHour, label)
    ScheduleColumn(
      events.map { it.asSchedule() },
      0,
      "",
      start,
      end,
      heightPerHour,
      Modifier.weight(1f),
      null,
      if (events.any { it.onClick != null }) {
        { event ->
          index.getValue(event.id).onClick?.invoke()
        }
      } else {
        null
      },
      label,
      { index.getValue(it.id).onClick != null },
    )
  }
}
