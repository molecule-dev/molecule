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

@OptIn(kotlin.js.ExperimentalWasmJsInterop::class)
@JsFun(
  """(n,locale)=>new Intl.NumberFormat(locale||undefined,
{style:'percent',minimumFractionDigits:2,maximumFractionDigits:2}).format(n/100)""",
)
private external fun percent(
  n: Double,
  locale: String,
): String

internal actual fun localizedTickerPercent(
  amount: Double,
  locale: String,
): String = percent(amount, locale)
