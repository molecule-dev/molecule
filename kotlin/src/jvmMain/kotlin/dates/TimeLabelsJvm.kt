package dev.molecule
import com.ibm.icu.text.DisplayContext
import com.ibm.icu.text.RelativeDateTimeFormatter
import com.ibm.icu.util.ULocale
import java.text.DateFormat
import java.util.Date
import java.util.Locale

internal actual fun localRelative(
  amount: Double,
  unit: String,
  locale: String?,
  style: RelativeStyle,
): String {
  val language = locale?.let { ULocale.forLanguageTag(it) } ?: ULocale.getDefault()
  val formatter =
    RelativeDateTimeFormatter.getInstance(
      language,
      null,
      RelativeDateTimeFormatter.Style.valueOf(style.name.uppercase()),
      DisplayContext.CAPITALIZATION_NONE,
    )
  return formatter.format(amount, RelativeDateTimeFormatter.RelativeDateTimeUnit.valueOf(unit.uppercase()))
}

internal actual fun localTimestamp(
  epoch: Double,
  locale: String?,
): String =
  DateFormat
    .getDateTimeInstance(
      DateFormat.MEDIUM,
      DateFormat.MEDIUM,
      locale?.let {
        Locale.forLanguageTag(it)
      } ?: Locale.getDefault(),
    ).format(Date(epoch.toLong()))

internal actual fun transactionDate(
  epoch: Long,
  locale: String,
): String =
  com.ibm.icu.text.DateFormat
    .getInstanceForSkeleton("yMMMd", ULocale.forLanguageTag(locale))
    .format(Date(epoch))
