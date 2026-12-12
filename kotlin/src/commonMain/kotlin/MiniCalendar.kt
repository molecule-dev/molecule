package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.LocalDate
import kotlinx.datetime.TimeZone
import kotlinx.datetime.plus
import kotlinx.datetime.todayIn
import kotlin.time.Clock

internal expect fun calendarLabel(
  date: LocalDate,
  locale: String,
  weekday: Boolean,
): String

fun miniCalendarDays(month: LocalDate): List<LocalDate> {
  val start = monthGrid(month, 7).first()
  return List(42) { start.plus(it, DateTimeUnit.DAY) }
}

@OptIn(kotlin.time.ExperimentalTime::class)
@Composable
fun MoleculeMiniCalendar(
  selectedDate: LocalDate? = null,
  month: LocalDate? = null,
  locale: String = LocalStrings.current.language,
  isDisabled: (LocalDate) -> Boolean = { false },
  onMonthChange: (LocalDate) -> Unit = {},
  onSelect: (LocalDate) -> Unit,
) {
  var internal by remember { mutableStateOf(month ?: selectedDate ?: Clock.System.todayIn(TimeZone.currentSystemDefault())) }
  val reference = month ?: internal
  val visible = LocalDate(reference.year, reference.month, 1)
  val days = remember(visible) { miniCalendarDays(visible) }

  fun move(delta: Int) {
    val next = visible.plus(delta, DateTimeUnit.MONTH)
    if (month == null) internal = next
    onMonthChange(next)
  }
  Column {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      val prev = t("miniCalendar.aria.previousMonth", "Previous month")
      val next = t("miniCalendar.aria.nextMonth", "Next month")
      TextButton({ move(-1) }, Modifier.semantics { contentDescription = prev }) { Text("‹") }
      Text(
        remember(visible, locale) {
          calendarLabel(visible, locale, false)
        },
        Modifier.weight(1f).semantics { heading() },
        textAlign = TextAlign.Center,
      )
      TextButton({ move(1) }, Modifier.semantics { contentDescription = next }) { Text("›") }
    }
    Row(Modifier.fillMaxWidth()) {
      days.take(7).forEach { day ->
        Text(remember(day, locale) { calendarLabel(day, locale, true) }, Modifier.weight(1f), textAlign = TextAlign.Center)
      }
    }
    days.chunked(7).forEach { week ->
      Row(Modifier.fillMaxWidth()) {
        week.forEach { day ->
          val active = selectedDate == day
          TextButton(
            { onSelect(day) },
            Modifier.weight(1f).semantics {
              selected = active
              contentDescription = day.toString()
            },
            enabled = !isDisabled(day),
          ) {
            Text(
              day.day.toString(),
              style = if (active) MaterialTheme.typography.titleMedium else MaterialTheme.typography.bodyMedium,
              color =
                when {
                  isDisabled(day) -> androidx.compose.material3.LocalContentColor.current
                  active -> MaterialTheme.colorScheme.primary
                  day.month == visible.month -> MaterialTheme.colorScheme.onSurface
                  else -> MaterialTheme.colorScheme.onSurfaceVariant
                },
            )
          }
        }
      }
    }
  }
}
