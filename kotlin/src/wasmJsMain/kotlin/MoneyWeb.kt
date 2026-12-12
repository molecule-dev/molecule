package dev.molecule

@OptIn(kotlin.js.ExperimentalWasmJsInterop::class)
@JsFun(
  """(amount, currency, locale, compact) => {
 const options = currency ? { style: 'currency', currency } : {};
 if (compact) Object.assign(options, { notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: 1 });
 return new Intl.NumberFormat(locale || undefined, options).format(amount);
}""",
)
private external fun number(
  amount: Double,
  currency: String,
  locale: String,
  compact: Boolean,
): String

internal actual fun localizedNumber(
  amount: Double,
  currency: String?,
  locale: String?,
  compact: Boolean,
): String = number(amount, currency.orEmpty(), locale.orEmpty(), compact)
