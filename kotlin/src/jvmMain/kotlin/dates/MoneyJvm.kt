package dev.molecule
import com.ibm.icu.number.Notation
import com.ibm.icu.number.NumberFormatter
import com.ibm.icu.number.Precision
import com.ibm.icu.util.Currency
import java.math.RoundingMode
import java.util.Locale

internal actual fun localizedNumber(
  amount: Double,
  currency: String?,
  locale: String?,
  compact: Boolean,
): String {
  var formatter =
    NumberFormatter
      .withLocale(
        locale?.let {
          Locale.forLanguageTag(it)
        } ?: Locale.getDefault(Locale.Category.FORMAT),
      ).roundingMode(RoundingMode.HALF_UP)
  if (currency != null) formatter = formatter.unit(Currency.getInstance(currency))
  if (compact) {
    formatter = formatter.notation(Notation.compactShort()).precision(Precision.maxFraction(1))
  } else if (currency == null) {
    formatter = formatter.precision(Precision.maxFraction(3))
  }
  return formatter.format(amount).toString()
}

internal actual fun localizedTickerPercent(
  amount: Double,
  locale: String,
): String =
  NumberFormatter
    .withLocale(
      Locale.forLanguageTag(locale),
    ).unit(com.ibm.icu.util.NoUnit.PERCENT)
    .precision(Precision.fixedFraction(2))
    .roundingMode(RoundingMode.HALF_UP)
    .format(amount)
    .toString()
