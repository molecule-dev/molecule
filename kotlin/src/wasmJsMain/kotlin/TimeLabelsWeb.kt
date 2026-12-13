@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

@JsFun("""(n,unit,locale,style) => new Intl.RelativeTimeFormat(locale || undefined,{numeric:'auto',style}).format(n,unit)""")
private external fun relative(
  n: Double,
  unit: String,
  locale: String,
  style: String,
): String

@JsFun("""(epoch,locale) => new Date(epoch).toLocaleString(locale || undefined)""")
private external fun timestamp(
  epoch: Double,
  locale: String,
): String

internal actual fun localRelative(
  amount: Double,
  unit: String,
  locale: String?,
  style: RelativeStyle,
) = relative(amount, unit, locale.orEmpty(), style.name.lowercase())

internal actual fun localTimestamp(
  epoch: Double,
  locale: String?,
) = timestamp(epoch, locale.orEmpty())

@JsFun("""(epoch,locale)=>new Date(epoch).toLocaleDateString(locale || undefined,{month:'short',day:'numeric',year:'numeric'})""")
private external fun shortDate(
  epoch: Double,
  locale: String,
): String

internal actual fun transactionDate(
  epoch: Long,
  locale: String,
) = shortDate(epoch.toDouble(), locale)
