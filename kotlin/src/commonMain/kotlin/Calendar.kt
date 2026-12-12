package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.LocalDate
import kotlinx.datetime.isoDayNumber
import kotlinx.datetime.plus

/** Inclusive calendar dates. Timed event boundaries are converted to local dates by the caller. */
data class CalendarEvent(
  val id: String,
  val title: String,
  val start: LocalDate,
  val end: LocalDate,
) {
  init {
    require(start <= end)
  }

  fun shift(days: Int) = copy(start = start.plus(days, DateTimeUnit.DAY), end = end.plus(days, DateTimeUnit.DAY))
}

fun monthGrid(
  date: LocalDate,
  firstDay: Int,
): List<LocalDate> {
  require(firstDay in 1..7)
  val first = LocalDate(date.year, date.month, 1)
  val lead = (first.dayOfWeek.isoDayNumber - firstDay + 7) % 7
  val days = (0 until 42).map { first.plus(it - lead, DateTimeUnit.DAY) }
  return days.chunked(7).takeWhile { week -> week.any { it.month == date.month } }.flatten()
}

@Composable
fun MoleculeCalendar(
  date: LocalDate,
  events: List<CalendarEvent>,
  firstDay: Int = 1,
  onSelect: (LocalDate) -> Unit,
  onEvent: (CalendarEvent) -> Unit,
) {
  Column {
    Row {
      TextButton(onClick = { onSelect(date.plus(-1, DateTimeUnit.MONTH)) }) { Text(t("common.previous", "Previous")) }
      Text(date.toString())
      TextButton(onClick = { onSelect(date.plus(1, DateTimeUnit.MONTH)) }) { Text(t("common.next", "Next")) }
    }
    monthGrid(date, firstDay).chunked(7).forEach { week ->
      Row(Modifier.fillMaxWidth()) {
        week.forEach { day ->
          val hasEvents = events.any { day in it.start..it.end }
          TextButton(onClick = { onSelect(day) }, modifier = Modifier.weight(1f).semantics { selected = day == date }) {
            Text(day.day.toString() + if (hasEvents) "•" else "")
          }
        }
      }
    }
    events.filter { date in it.start..it.end }.forEach { event ->
      TextButton(onClick = { onEvent(event) }) { Text(event.title) }
    }
  }
}
