@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import kotlinx.coroutines.delay
import kotlin.math.abs
import kotlin.math.roundToLong
import kotlin.time.Clock

enum class RelativeStyle { Long, Short, Narrow, Compact }

enum class CountdownFormat { Compact, Long, Colon }

internal expect fun localRelative(
  amount: Double,
  unit: String,
  locale: String?,
  style: RelativeStyle,
): String

internal expect fun localTimestamp(
  epoch: Double,
  locale: String?,
): String

private val relativeUnits =
  linkedMapOf(
    "year" to 31536000,
    "month" to 2592000,
    "week" to 604800,
    "day" to 86400,
    "hour" to 3600,
    "minute" to 60,
    "second" to 1,
  )

fun relativeTime(
  then: Double,
  now: Double =
    Clock.System
      .now()
      .toEpochMilliseconds()
      .toDouble(),
  locale: String? = null,
  style: RelativeStyle = RelativeStyle.Long,
): String {
  if (!then.isFinite() || !now.isFinite())return ""
  val seconds = ((then - now) / 1000).roundToLong()
  val unit = relativeUnits.entries.firstOrNull { abs(seconds) >= it.value }?.key ?: "second"
  val count = (seconds.toDouble() / relativeUnits.getValue(unit)).roundToLong()
  if (style != RelativeStyle.Compact)return localRelative(count.toDouble(), unit, locale, style)
  if (count == 0L)return "now"
  val suffix = if (unit == "month")"mo" else unit.take(1)
  return if (count < 0)"${abs(count)}$suffix ago" else "in $count$suffix"
}

data class CountdownState(
  val days: Long,
  val hours: Long,
  val minutes: Long,
  val seconds: Long,
  val remainingMs: Long,
) {
  val expired get() = remainingMs <= 0

  fun display(
    format: CountdownFormat,
    strings: Strings = Strings(emptyMap()),
  ): String {
    val values = listOf(days, hours, minutes, seconds)
    if (format == CountdownFormat.Colon)return values.joinToString(":") { it.toString().padStart(2, '0') }
    val units = listOf("day", "hour", "minute", "second")
    val labels = mutableListOf<String>()
    values.forEachIndexed { i, n ->
      val unit = units[i]
      if (format == CountdownFormat.Compact) {
        if (n > 0 || labels.isNotEmpty() || i == 3)labels.add(n.toString() + strings.t("countdown.$unit.short", unit.take(1)))
      } else if (n > 0 || i == 3) {
        val suffix = if (n == 1L)"" else "s"
        labels.add(strings.t("countdown.$unit.${if (n == 1L)"one" else "other"}", "{{n}} $unit$suffix", mapOf("n" to n.toString())))
      }
    }
    return labels.joinToString(" ")
  }
}

fun countdown(
  target: Long,
  now: Long,
): CountdownState {
  val ms = target - now
  val remaining = ms.coerceAtLeast(0) / 1000
  return CountdownState(remaining / 86400, remaining / 3600 % 24, remaining / 60 % 60, remaining % 60, ms)
}

@Composable
private fun ticker(
  target: Long,
  interval: Long,
  stopAtTarget: Boolean,
  read: () -> Long,
): Long {
  val clock by rememberUpdatedState(read)
  var now by remember(target, interval) { mutableLongStateOf(clock()) }
  LaunchedEffect(target, interval, stopAtTarget) {
    if (interval > 0) {
      while (!stopAtTarget || now < target) {
        delay(if (stopAtTarget)minOf(interval, target - now) else interval)
        now = clock()
      }
    }
  }
  return now
}

@Composable
fun MoleculeCountdown(
  target: Long,
  format: CountdownFormat = CountdownFormat.Compact,
  tickMs: Long = 1000,
  expired: ContentSlot? = null,
  render: (@Composable (CountdownState) -> Unit)? = null,
  clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
  val state = countdown(target, ticker(target, tickMs, true, clock))
  when {
    state.expired && expired != null -> expired()
    render != null -> render(state)
    else -> Text(state.display(format, LocalStrings.current))
  }
}

@Composable
fun MoleculeRelativeTime(
  date: Long,
  locale: String = LocalStrings.current.language,
  style: RelativeStyle = RelativeStyle.Long,
  titleLocale: String = locale,
  refreshMs: Long = 60000,
  clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
  val now = ticker(date, refreshMs, false, clock)
  val title = remember(date, titleLocale) { localTimestamp(date.toDouble(), titleLocale) }
  Text(relativeTime(date.toDouble(), now.toDouble(), locale, style), Modifier.semantics { stateDescription = title })
}
