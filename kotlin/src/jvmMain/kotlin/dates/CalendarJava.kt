package dev.molecule

import kotlinx.datetime.LocalDate
import kotlinx.datetime.toJavaLocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

internal actual fun calendarLabel(
  date: LocalDate,
  locale: String,
  weekday: Boolean,
): String {
  val pattern = if (weekday)"EEEEE" else "LLLL yyyy"
  return date.toJavaLocalDate().format(DateTimeFormatter.ofPattern(pattern, Locale.forLanguageTag(locale)))
}

internal actual fun shortWeekday(
  date: LocalDate,
  locale: String,
): String = date.toJavaLocalDate().format(DateTimeFormatter.ofPattern("EEE", Locale.forLanguageTag(locale)))
