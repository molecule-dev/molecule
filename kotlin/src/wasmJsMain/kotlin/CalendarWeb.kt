package dev.molecule

import kotlinx.datetime.LocalDate

@OptIn(kotlin.js.ExperimentalWasmJsInterop::class)
@JsFun(
  """(iso, locale, weekday) => {
 const format = weekday ? {weekday:'narrow'} : {month:'long',year:'numeric'};
 return new Intl.DateTimeFormat(locale, {...format,timeZone:'UTC'}).format(new Date(iso));
}""",
)
private external fun formatDay(
  iso: String,
  locale: String,
  weekday: Boolean,
): String

internal actual fun calendarLabel(
  date: LocalDate,
  locale: String,
  weekday: Boolean,
) = formatDay(date.toString(), locale, weekday)

@OptIn(kotlin.js.ExperimentalWasmJsInterop::class)
@JsFun("""(iso, locale) => new Intl.DateTimeFormat(locale, {weekday:'short',timeZone:'UTC'}).format(new Date(iso))""")
private external fun shortName(
  iso: String,
  locale: String,
): String

internal actual fun shortWeekday(
  date: LocalDate,
  locale: String,
) = shortName(date.toString(), locale)
