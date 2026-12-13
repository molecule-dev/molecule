@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.LocalDate
import kotlinx.datetime.TimeZone
import kotlinx.datetime.atStartOfDayIn
import kotlinx.datetime.isoDayNumber
import kotlinx.datetime.plus
import kotlinx.datetime.toLocalDateTime
import kotlinx.datetime.todayIn
import kotlinx.serialization.json.JsonObject
import kotlin.math.roundToInt
import kotlin.time.Clock
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant

enum class CalendarView { Month, Week, Day, Agenda }

data class ScheduledEvent(
  val id: String,
  val title: String,
  val start: Instant,
  val end: Instant,
  val allDay: Boolean = false,
  val color: String? = null,
  val metadata: JsonObject = JsonObject(emptyMap()),
) {
  init {
    require(id.isNotBlank() && end >= start)
  }
}

data class CalendarChange(
  val event: ScheduledEvent,
  val newStart: Instant,
  val newEnd: Instant,
)

data class CalendarOptions(
  val events: List<ScheduledEvent>,
  val zone: TimeZone = TimeZone.currentSystemDefault(),
  val date: LocalDate = Clock.System.todayIn(zone),
  val view: CalendarView = CalendarView.Month,
  val firstDay: Int = 0,
  val locale: String = "en",
  val editable: Boolean = false,
  val onEvent: (ScheduledEvent) -> Unit = {},
  val onDate: (LocalDate) -> Unit = {},
  val onDrop: (CalendarChange) -> Unit = {},
  val onResize: (CalendarChange) -> Unit = {},
) {
  init {
    require(firstDay in 0..6)
  }
}

interface CalendarInstance {
  val options: CalendarOptions
  val date: LocalDate
  val view: CalendarView
  val events: List<ScheduledEvent>

  fun moveTo(value: LocalDate)

  fun switchView(value: CalendarView)

  fun today()

  fun previous()

  fun next()

  fun choose(day: LocalDate)

  fun open(id: String)

  fun days(): List<LocalDate>

  fun on(day: LocalDate): List<ScheduledEvent>

  fun replaceEvents(value: List<ScheduledEvent>)

  fun add(event: ScheduledEvent)

  fun remove(id: String)

  fun update(
    id: String,
    change: (ScheduledEvent) -> ScheduledEvent,
  )

  fun resizeEvent(
    id: String,
    newStart: Instant,
    newEnd: Instant,
  )

  fun destroy()
}

fun interface CalendarProvider {
  fun create(options: CalendarOptions): Agenda
}

val calendarKey = Key<CalendarProvider>("calendar")
val composeCalendar = CalendarProvider { Agenda(it) }

fun Registry.setCalendarProvider(provider: CalendarProvider) = bond(calendarKey, provider)

fun Registry.hasCalendarProvider(): Boolean = isBonded(calendarKey)

fun Registry.getCalendarProvider(): CalendarProvider = getProvider(calendarKey)

fun Registry.createCalendar(options: CalendarOptions = CalendarOptions(events = emptyList())): Agenda =
  getCalendarProvider().create(options)

class Agenda(
  override val options: CalendarOptions,
) : CalendarInstance {
  override var date by mutableStateOf(options.date)
    private set
  override var view by mutableStateOf(options.view)
    private set
  override var events by mutableStateOf<List<ScheduledEvent>>(emptyList())
    private set
  private var disposed = false

  init {
    replaceEvents(options.events)
  }

  override fun moveTo(value: LocalDate) {
    check(!disposed)
    date = value
  }

  override fun switchView(value: CalendarView) {
    check(!disposed)
    view = value
  }

  override fun today() {
    moveTo(Clock.System.todayIn(options.zone))
  }

  private fun step(n: Int) =
    moveTo(
      when (view) {
        CalendarView.Month -> date.plus(n, DateTimeUnit.MONTH)
        CalendarView.Week, CalendarView.Agenda -> date.plus(n * 7, DateTimeUnit.DAY)
        CalendarView.Day -> date.plus(n, DateTimeUnit.DAY)
      },
    )

  override fun previous() = step(-1)

  override fun next() = step(1)

  override fun choose(day: LocalDate) {
    moveTo(day)
    options.onDate(day)
  }

  override fun open(id: String) {
    check(!disposed)
    options.onEvent(events.first { it.id == id })
  }

  override fun days(): List<LocalDate> {
    val start = options.firstDay.takeIf { it > 0 } ?: 7
    val offset = (date.dayOfWeek.isoDayNumber - start + 7) % 7
    return when (view) {
      CalendarView.Month -> monthGrid(date, start)
      CalendarView.Day -> listOf(date)
      CalendarView.Week -> List(7) { date.plus(it - offset, DateTimeUnit.DAY) }
      CalendarView.Agenda -> List(7) { date.plus(it, DateTimeUnit.DAY) }
    }
  }

  override fun on(day: LocalDate): List<ScheduledEvent> {
    val start = day.atStartOfDayIn(options.zone)
    val end = day.plus(1, DateTimeUnit.DAY).atStartOfDayIn(options.zone)
    return events.filter { it.start < end && (it.end > start || it.start == start) }.sortedBy { it.start }
  }

  override fun replaceEvents(value: List<ScheduledEvent>) {
    check(!disposed)
    require(value.distinctBy { it.id }.size == value.size)
    events = value.toList()
  }

  override fun add(event: ScheduledEvent) = replaceEvents(events + event)

  override fun remove(id: String) = replaceEvents(events.filterNot { it.id == id })

  override fun update(
    id: String,
    change: (ScheduledEvent) -> ScheduledEvent,
  ) {
    replaceEvents(events.map { item -> if (item.id == id) change(item).also { require(it.id == id) } else item })
  }

  override fun resizeEvent(
    id: String,
    newStart: Instant,
    newEnd: Instant,
  ) {
    check(!disposed)
    if (!options.editable || newEnd < newStart) return
    val event = events.firstOrNull { it.id == id } ?: return
    update(id) { it.copy(start = newStart, end = newEnd) }
    options.onResize(CalendarChange(event, newStart, newEnd))
  }

  fun edit(
    id: String,
    delta: Duration,
    resize: Boolean = false,
  ) {
    check(!disposed)
    if (!options.editable || delta == Duration.ZERO) return
    val event = events.firstOrNull { it.id == id } ?: return
    val start = if (resize) event.start else event.start + delta
    val end = event.end + delta
    if (end < start) return
    update(id) { it.copy(start = start, end = end) }
    val payload = CalendarChange(event, start, end)
    if (resize) options.onResize(payload) else options.onDrop(payload)
  }

  override fun destroy() {
    events = emptyList()
    disposed = true
  }
}

@Composable
private fun calendarDrag(
  agenda: Agenda,
  event: ScheduledEvent,
  resize: Boolean,
): Modifier {
  if (!agenda.options.editable) return Modifier
  val step = LocalTokens.current.control
  return Modifier.pointerInput(agenda, event, resize, step) {
    var pixels = 0f
    detectDragGestures(onDragStart = { pixels = 0f }, onDragEnd = {
      val units = (pixels / step.toPx()).roundToInt()
      agenda.edit(event.id, (units * 15).minutes, resize)
    }) { change, offset ->
      change.consume()
      pixels += offset.y
    }
  }
}

@Composable
fun MoleculeAgenda(agenda: Agenda) {
  val options = agenda.options
  Column {
    Row(Modifier.horizontalScroll(rememberScrollState())) {
      TextButton({ agenda.previous() }) { Text(t("common.previous", "Previous")) }
      TextButton({ agenda.today() }) { Text(t("calendar.today", "Today")) }
      TextButton({ agenda.next() }) { Text(t("common.next", "Next")) }
      for (view in CalendarView.entries) {
        FilterChip(agenda.view == view, { agenda.switchView(view) }, { Text(t("calendar.${view.name.lowercase()}", view.name)) })
      }
    }
    Text(calendarLabel(agenda.date, options.locale, false))
    val days = agenda.days()
    for (week in days.chunked(7)) {
      Row(Modifier.horizontalScroll(rememberScrollState())) {
        for (day in week) {
          val label = shortWeekday(day, options.locale) + " " + day.day + (if (agenda.on(day).isEmpty()) "" else "•")
          FilterChip(day == agenda.date, { agenda.choose(day) }, { Text(label) })
        }
      }
    }
    val visible = if (agenda.view == CalendarView.Month) listOf(agenda.date) else days
    for (day in visible) {
      for (event in agenda.on(day)) {
        Row(Modifier.horizontalScroll(rememberScrollState())) {
          val time =
            if (event.allDay) {
              t("calendar.allDay", "All day")
            } else {
              event.start
                .toLocalDateTime(options.zone)
                .time
                .toString()
            }
          TextButton({ agenda.open(event.id) }, modifier = calendarDrag(agenda, event, false)) {
            Text(shortWeekday(day, options.locale) + " " + day.day + " " + time + " " + event.title)
          }
          if (options.editable) {
            TextButton({ agenda.edit(event.id, 15.minutes) }) { Text(t("calendar.moveLater", "Move 15 min later")) }
            TextButton({
              agenda.edit(event.id, 15.minutes, true)
            }, modifier = calendarDrag(agenda, event, true)) { Text(t("calendar.extend", "Extend by 15 min")) }
          }
        }
      }
    }
  }
}
