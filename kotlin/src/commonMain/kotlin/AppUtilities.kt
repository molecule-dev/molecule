@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.round
import kotlin.random.Random
import kotlin.time.Clock

// --- Async utilities ---

enum class PromiseStatus { Idle, Pending, Resolved, Rejected }

data class PromiseState<T>(
  val status: PromiseStatus = PromiseStatus.Idle,
  val value: T? = null,
  val error: Throwable? = null,
)

suspend fun sleep(ms: Long) {
  if (ms > 0L) delay(ms)
}

class DebouncedAction<T>(
  private val scope: CoroutineScope,
  private val delayMs: Long,
  private val action: suspend (T) -> Unit,
) {
  private var job: Job? = null

  operator fun invoke(arg: T) {
    job?.cancel()
    job =
      scope.launch {
        if (delayMs > 0L) delay(delayMs)
        action(arg)
      }
  }

  fun cancel() {
    job?.cancel()
    job = null
  }
}

fun <T> debounce(
  scope: CoroutineScope,
  delayMs: Long,
  action: suspend (T) -> Unit,
): DebouncedAction<T> = DebouncedAction(scope, delayMs, action)

class ThrottledAction<T>(
  private val limitMs: Long,
  private val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
  private val action: (T) -> Unit,
) {
  private var lastRunAt: Long? = null

  operator fun invoke(arg: T): Boolean {
    val now = clock()
    val prev = lastRunAt
    if (prev == null || now - prev >= limitMs) {
      lastRunAt = now
      action(arg)
      return true
    }
    return false
  }
}

fun <T> throttle(
  limitMs: Long,
  clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
  action: (T) -> Unit,
): ThrottledAction<T> = ThrottledAction(limitMs, clock, action)

data class AsyncRetryOptions(
  val maxAttempts: Int = 3,
  val initialDelayMs: Long = 1_000L,
  val maxDelayMs: Long = 30_000L,
  val backoffFactor: Double = 2.0,
)

suspend fun <T> retryAsync(
  options: AsyncRetryOptions = AsyncRetryOptions(),
  delayFn: suspend (Long) -> Unit = { delay(it) },
  block: suspend (attempt: Int) -> T,
): T {
  require(options.maxAttempts >= 1) { "maxAttempts must be at least 1" }
  var currentDelay = options.initialDelayMs
  var lastError: Throwable? = null
  for (attempt in 1..options.maxAttempts) {
    try {
      return block(attempt)
    } catch (t: Throwable) {
      if (t is CancellationException) throw t
      lastError = t
      if (attempt >= options.maxAttempts) break
      val wait = min(currentDelay, options.maxDelayMs)
      if (wait > 0L) delayFn(wait)
      currentDelay = (currentDelay * options.backoffFactor).toLong().coerceAtMost(options.maxDelayMs)
    }
  }
  throw lastError ?: IllegalStateException("retryAsync failed without cause")
}

// --- Clipboard safe helpers ---

suspend fun copyToClipboard(
  text: String,
  clipboard: Clipboard? = null,
): Boolean =
  try {
    val target = clipboard ?: return false
    target.write(text)
    true
  } catch (c: CancellationException) {
    throw c
  } catch (_: Throwable) {
    false
  }

suspend fun readFromClipboard(clipboard: Clipboard? = null): String? =
  try {
    clipboard?.read()
  } catch (c: CancellationException) {
    throw c
  } catch (_: Throwable) {
    null
  }

// --- Date / timeAgo ---

data class TimeAgoOptions(
  val abbreviate: Boolean = false,
  val nowMillis: Long? = null,
  val invalidFallback: String = "",
)

fun timeAgo(
  epochMillis: Long?,
  options: TimeAgoOptions = TimeAgoOptions(),
): String {
  if (epochMillis == null) return options.invalidFallback
  val now = options.nowMillis ?: Clock.System.now().toEpochMilliseconds()
  val diffSec = ((now - epochMillis) / 1_000L).coerceAtLeast(0L)
  val abbr = options.abbreviate
  return when {
    diffSec < 60L -> if (abbr) "now" else "just now"
    diffSec < 3_600L -> {
      val m = diffSec / 60L
      if (abbr) {
        "${m}m"
      } else if (m == 1L) {
        "1 minute ago"
      } else {
        "$m minutes ago"
      }
    }
    diffSec < 86_400L -> {
      val h = diffSec / 3_600L
      if (abbr) {
        "${h}h"
      } else if (h == 1L) {
        "1 hour ago"
      } else {
        "$h hours ago"
      }
    }
    diffSec < 604_800L -> {
      val d = diffSec / 86_400L
      if (abbr) {
        "${d}d"
      } else if (d == 1L) {
        "1 day ago"
      } else {
        "$d days ago"
      }
    }
    diffSec < 31_536_000L -> {
      val w = diffSec / 604_800L
      if (abbr) {
        "${w}w"
      } else if (w == 1L) {
        "1 week ago"
      } else {
        "$w weeks ago"
      }
    }
    else -> {
      val y = diffSec / 31_536_000L
      if (abbr) {
        "${y}y"
      } else if (y == 1L) {
        "1 year ago"
      } else {
        "$y years ago"
      }
    }
  }
}

fun timeAgo(
  epochMillis: Double,
  options: TimeAgoOptions = TimeAgoOptions(),
): String = if (!epochMillis.isFinite()) options.invalidFallback else timeAgo(epochMillis.toLong(), options)

// --- URL-safe Base64 encoding ---

private const val BASE64_URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

fun byteArrayToUrlBase64(bytes: ByteArray): String {
  if (bytes.isEmpty()) return ""
  val out = StringBuilder((bytes.size * 4 + 2) / 3)
  var i = 0
  while (i < bytes.size) {
    val b0 = bytes[i].toInt() and 0xFF
    val b1 = if (i + 1 < bytes.size) bytes[i + 1].toInt() and 0xFF else 0
    val b2 = if (i + 2 < bytes.size) bytes[i + 2].toInt() and 0xFF else 0
    val triple = (b0 shl 16) or (b1 shl 8) or b2
    out.append(BASE64_URL_ALPHABET[(triple shr 18) and 0x3F])
    out.append(BASE64_URL_ALPHABET[(triple shr 12) and 0x3F])
    if (i + 1 < bytes.size) out.append(BASE64_URL_ALPHABET[(triple shr 6) and 0x3F])
    if (i + 2 < bytes.size) out.append(BASE64_URL_ALPHABET[triple and 0x3F])
    i += 3
  }
  return out.toString()
}

fun urlBase64ToByteArray(base64String: String): ByteArray {
  val normalized =
    base64String
      .trim()
      .replace('+', '-')
      .replace('/', '_')
      .trimEnd('=')
  if (normalized.isEmpty()) return ByteArray(0)
  val decodeMap = IntArray(128) { -1 }
  for (idx in BASE64_URL_ALPHABET.indices) {
    decodeMap[BASE64_URL_ALPHABET[idx].code] = idx
  }
  val output = mutableListOf<Byte>()
  var buffer = 0
  var bits = 0
  for (ch in normalized) {
    val code = ch.code
    require(code < 128 && decodeMap[code] >= 0) { "Invalid base64url character: '$ch'" }
    buffer = (buffer shl 6) or decodeMap[code]
    bits += 6
    if (bits >= 8) {
      bits -= 8
      output += ((buffer shr bits) and 0xFF).toByte()
    }
  }
  return output.toByteArray()
}

// --- Error Messages ---

val defaultErrorMessages: Map<String, String> =
  mapOf(
    "NETWORK_ERROR" to "Unable to connect. Please check your network connection.",
    "TIMEOUT" to "The request timed out. Please try again.",
    "UNAUTHORIZED" to "Please sign in to continue.",
    "FORBIDDEN" to "You do not have permission to perform this action.",
    "NOT_FOUND" to "The requested resource was not found.",
    "VALIDATION_ERROR" to "Please check your input and try again.",
    "SERVER_ERROR" to "Something went wrong on our end. Please try again later.",
    "UNKNOWN" to "An unexpected error occurred.",
  )

data class StructuredErrorObject(
  val code: String? = null,
  val message: String? = null,
  val error: String? = null,
)

fun getErrorMessage(
  error: Any?,
  customMessages: Map<String, String> = emptyMap(),
  t: ((String, String) -> String)? = null,
): String {
  fun resolveCode(code: String): String {
    customMessages[code]?.let { return it }
    val fallback = defaultErrorMessages[code] ?: defaultErrorMessages.getValue("UNKNOWN")
    return t?.invoke("errors.$code", fallback) ?: fallback
  }

  return when (error) {
    null -> resolveCode("UNKNOWN")
    is String ->
      if (error in customMessages ||
        error in defaultErrorMessages
      ) {
        resolveCode(error)
      } else {
        error.ifBlank { resolveCode("UNKNOWN") }
      }
    is HttpError ->
      when {
        error.aborted -> resolveCode("TIMEOUT")
        error.status == 0 -> resolveCode("NETWORK_ERROR")
        error.status == 401 -> resolveCode("UNAUTHORIZED")
        error.status == 403 -> resolveCode("FORBIDDEN")
        error.status == 404 -> resolveCode("NOT_FOUND")
        error.status == 422 || error.status == 400 -> serverErrorMessage(error) ?: resolveCode("VALIDATION_ERROR")
        error.status >= 500 -> resolveCode("SERVER_ERROR")
        else -> serverErrorMessage(error) ?: error.message ?: resolveCode("UNKNOWN")
      }
    is Throwable -> {
      val name = error::class.simpleName.orEmpty()
      val msg = error.message.orEmpty()
      when {
        "Abort" in name || "Timeout" in name -> resolveCode("TIMEOUT")
        "fetch" in msg.lowercase() || "network" in msg.lowercase() -> resolveCode("NETWORK_ERROR")
        msg.isNotBlank() -> msg
        else -> resolveCode("UNKNOWN")
      }
    }
    is StructuredErrorObject -> {
      val code = error.code
      when {
        !code.isNullOrBlank() && (code in customMessages || code in defaultErrorMessages) -> resolveCode(code)
        !error.message.isNullOrBlank() -> error.message
        !error.error.isNullOrBlank() -> error.error
        else -> resolveCode("UNKNOWN")
      }
    }
    is Map<*, *> -> {
      val code = error["code"]?.toString()
      val msg = error["message"]?.toString()
      val err = error["error"]?.toString()
      when {
        !code.isNullOrBlank() && (code in customMessages || code in defaultErrorMessages) -> resolveCode(code)
        !msg.isNullOrBlank() -> msg
        !err.isNullOrBlank() -> err
        else -> resolveCode("UNKNOWN")
      }
    }
    else -> resolveCode("UNKNOWN")
  }
}

// --- Formatting ---

fun getHumanFileSize(
  bytes: Long,
  decimals: Int = 2,
): String {
  if (bytes <= 0L) return "0 B"
  val units = listOf("B", "KB", "MB", "GB", "TB", "PB")
  val safeDecimals = decimals.coerceAtLeast(0)
  var value = bytes.toDouble()
  var unitIndex = 0
  while (value >= 1024.0 && unitIndex < units.lastIndex) {
    value /= 1024.0
    unitIndex++
  }
  if (unitIndex == 0) return "$bytes B"
  val formatted = formatFixedDecimals(value, safeDecimals)
  return "$formatted ${units[unitIndex]}"
}

private fun formatFixedDecimals(
  value: Double,
  decimals: Int,
): String {
  if (decimals <= 0) return round(value).toLong().toString()
  val factor = 10.0.pow(decimals)
  val scaled = round(abs(value) * factor).toLong()
  val intPart = scaled / factor.toLong()
  val fracPart = (scaled % factor.toLong()).toString().padStart(decimals, '0')
  val sign = if (value < 0) "-" else ""
  return "$sign$intPart.$fracPart"
}

private fun groupIntegerWithSeparator(
  intDigits: String,
  separator: String,
): String {
  if (intDigits.length <= 3) return intDigits
  val sb = StringBuilder()
  val rem = intDigits.length % 3
  if (rem > 0) sb.append(intDigits.substring(0, rem))
  var i = rem
  while (i < intDigits.length) {
    if (sb.isNotEmpty()) sb.append(separator)
    sb.append(intDigits.substring(i, i + 3))
    i += 3
  }
  return sb.toString()
}

private fun localeSeparators(locale: String): Pair<String, String> {
  val lang = locale.lowercase().substringBefore('-').substringBefore('_')
  return when (lang) {
    "de", "es", "it", "pt", "nl", "tr", "vi", "id", "pl" -> "." to ","
    "fr", "ru", "sv", "fi", "cs", "uk" -> " " to ","
    else -> "," to "."
  }
}

fun formatUtilityNumber(
  value: Double,
  locale: String = "en-US",
  decimals: Int? = null,
): String {
  if (!value.isFinite()) return ""
  val (groupSep, decSep) = localeSeparators(locale)
  val negative = value < 0
  val absVal = abs(value)
  val raw =
    if (decimals != null) {
      formatFixedDecimals(absVal, decimals)
    } else if (floor(absVal) == absVal) {
      absVal.toLong().toString()
    } else {
      absVal.toString()
    }
  val parts = raw.split('.')
  val groupedInt = groupIntegerWithSeparator(parts[0], groupSep)
  val sign = if (negative) "-" else ""
  return if (parts.size > 1) "$sign$groupedInt$decSep${parts[1]}" else "$sign$groupedInt"
}

fun formatUtilityCurrency(
  value: Double,
  currency: String = "USD",
  locale: String = "en-US",
): String {
  if (!value.isFinite()) return ""
  val symbol =
    when (currency.uppercase()) {
      "USD" -> "$"
      "EUR" -> "\u20AC"
      "GBP" -> "\u00A3"
      "JPY" -> "\u00A5"
      "CAD" -> "CA$"
      "AUD" -> "A$"
      else -> "${currency.uppercase()} "
    }
  val decimals = if (currency.uppercase() == "JPY") 0 else 2
  val negative = value < 0
  val formatted = formatUtilityNumber(abs(value), locale, decimals)
  return if (negative) "-$symbol$formatted" else "$symbol$formatted"
}

fun formatUtilityPercent(
  value: Double,
  decimals: Int = 0,
  locale: String = "en-US",
): String {
  if (!value.isFinite()) return ""
  val formatted = formatUtilityNumber(value * 100.0, locale, decimals)
  return "$formatted%"
}

// --- Random & UUID ---

private const val DEFAULT_RANDOM_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

fun randomString(
  length: Int = 16,
  chars: String = DEFAULT_RANDOM_CHARS,
  random: Random = Random.Default,
): String {
  require(length >= 0) { "length must be non-negative" }
  require(chars.isNotEmpty()) { "chars must not be empty" }
  if (length == 0) return ""
  return buildString(length) {
    repeat(length) {
      append(chars[random.nextInt(chars.length)])
    }
  }
}

fun uuidV4(random: Random = Random.Default): String {
  val bytes = random.nextBytes(16)
  bytes[6] = ((bytes[6].toInt() and 0x0F) or 0x40).toByte()
  bytes[8] = ((bytes[8].toInt() and 0x3F) or 0x80).toByte()
  val hex = bytes.joinToString("") { (it.toInt() and 0xFF).toString(16).padStart(2, '0') }
  return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20, 32)}"
}

// --- String utilities ---

data class AlphanumericOptions(
  val allowSpaces: Boolean = false,
  val allowDashes: Boolean = false,
  val allowUnderscores: Boolean = false,
  val minLength: Int? = null,
  val maxLength: Int? = null,
)

fun isAlphanumeric(
  value: String,
  options: AlphanumericOptions = AlphanumericOptions(),
): Boolean {
  val minLen = options.minLength
  val maxLen = options.maxLength
  if (minLen != null && minLen < 0) return false
  if (maxLen != null && maxLen < 0) return false
  if (minLen != null && maxLen != null && maxLen < minLen) return false
  if (minLen != null && value.length < minLen) return false
  if (maxLen != null && value.length > maxLen) return false
  if (value.isEmpty()) return minLen == null || minLen == 0
  return value.all { ch ->
    ch in 'a'..'z' ||
      ch in 'A'..'Z' ||
      ch in '0'..'9' ||
      (options.allowSpaces && ch == ' ') ||
      (options.allowDashes && ch == '-') ||
      (options.allowUnderscores && ch == '_')
  }
}

fun alphanumeric(
  value: String,
  options: AlphanumericOptions = AlphanumericOptions(),
): String {
  val filtered =
    buildString(value.length) {
      for (ch in value) {
        val ok =
          ch in 'a'..'z' ||
            ch in 'A'..'Z' ||
            ch in '0'..'9' ||
            (options.allowSpaces && ch == ' ') ||
            (options.allowDashes && ch == '-') ||
            (options.allowUnderscores && ch == '_')
        if (ok) append(ch)
      }
    }
  val maxLen = options.maxLength
  return if (maxLen != null && maxLen >= 0 && filtered.length > maxLen) filtered.take(maxLen) else filtered
}

fun truncate(
  value: String,
  maxLength: Int,
  suffix: String = "...",
): String {
  if (maxLength <= 0) return ""
  if (value.length <= maxLength) return value
  if (maxLength <= suffix.length) return suffix.take(maxLength)
  return value.take(maxLength - suffix.length) + suffix
}

fun toTitleCase(value: String): String =
  value.split(Regex("\\s+")).joinToString(" ") { word ->
    if (word.isEmpty()) {
      word
    } else {
      word.first().uppercaseChar() + word.drop(1).lowercase()
    }
  }

fun toKebabCase(value: String): String =
  value
    .replace(Regex("([a-z0-9])([A-Z])"), "$1-$2")
    .replace(Regex("[\\s_]+"), "-")
    .replace(Regex("-+"), "-")
    .trim('-')
    .lowercase()

fun toCamelCase(value: String): String {
  val words =
    value
      .replace(Regex("([a-z0-9])([A-Z])"), "$1 $2")
      .split(Regex("[^a-zA-Z0-9]+"))
      .filter { it.isNotEmpty() }
  if (words.isEmpty()) return ""
  return buildString {
    append(words.first().lowercase())
    for (w in words.drop(1)) {
      append(w.first().uppercaseChar())
      append(w.drop(1).lowercase())
    }
  }
}

// --- URL utilities ---

fun toQueryString(params: Map<String, Any?>): String =
  params.entries
    .filter { it.value != null }
    .joinToString("&") { (k, v) -> "${percentEncodeQuery(k)}=${percentEncodeQuery(v.toString())}" }

fun parseQueryString(queryString: String): Map<String, String> {
  val trimmed = queryString.removePrefix("?").trim()
  if (trimmed.isEmpty()) return emptyMap()
  val result = linkedMapOf<String, String>()
  for (pair in trimmed.split('&')) {
    if (pair.isEmpty()) continue
    val eq = pair.indexOf('=')
    if (eq < 0) {
      result[percentDecodeQuery(pair)] = ""
    } else {
      result[percentDecodeQuery(pair.substring(0, eq))] = percentDecodeQuery(pair.substring(eq + 1))
    }
  }
  return result
}

private fun percentEncodeQuery(value: String): String {
  val bytes = value.encodeToByteArray()
  val sb = StringBuilder(bytes.size)
  for (b in bytes) {
    val c = b.toInt() and 0xFF
    val ok =
      (c in 'a'.code..'z'.code) ||
        (c in 'A'.code..'Z'.code) ||
        (c in '0'.code..'9'.code) ||
        c == '-'.code ||
        c == '_'.code ||
        c == '.'.code ||
        c == '~'.code
    if (ok) {
      sb.append(c.toChar())
    } else {
      sb.append('%')
      sb.append(c.toString(16).uppercase().padStart(2, '0'))
    }
  }
  return sb.toString()
}

private fun percentDecodeQuery(value: String): String {
  val bytes = mutableListOf<Byte>()
  var i = 0
  while (i < value.length) {
    val ch = value[i]
    if (ch == '+') {
      bytes += ' '.code.toByte()
      i++
    } else if (ch == '%' && i + 2 < value.length) {
      val hex = value.substring(i + 1, i + 3).toIntOrNull(16)
      if (hex != null) {
        bytes += hex.toByte()
        i += 3
      } else {
        bytes += ch.code.toByte()
        i++
      }
    } else {
      for (b in ch.toString().encodeToByteArray()) bytes += b
      i++
    }
  }
  return bytes.toByteArray().decodeToString()
}

fun isInternalUrl(
  url: String,
  currentOrigin: String? = null,
): Boolean {
  val trimmed = url.trim()
  if (trimmed.isEmpty()) return true
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true
  if (trimmed.startsWith("#") || trimmed.startsWith("?")) return true
  if (trimmed.startsWith("//")) return false
  val schemeMatch = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*):").find(trimmed)
  if (schemeMatch == null) return true
  val scheme = schemeMatch.groupValues[1].lowercase()
  if (scheme != "http" && scheme != "https") return false
  if (currentOrigin.isNullOrBlank()) return false
  val targetOrigin = extractOrigin(trimmed) ?: return false
  return targetOrigin.equals(currentOrigin.trimEnd('/'), ignoreCase = true)
}

private fun extractOrigin(url: String): String? {
  val m = Regex("^(https?://[^/?#]+)", RegexOption.IGNORE_CASE).find(url) ?: return null
  return m.groupValues[1]
}

data class OpenUrlOptions(
  val newWindow: Boolean = true,
  val target: String? = null,
)

fun openUrl(
  url: String,
  options: OpenUrlOptions = OpenUrlOptions(),
  handler: ((url: String, target: String) -> Unit)? = null,
): String {
  val target = options.target ?: if (options.newWindow) "_blank" else "_self"
  handler?.invoke(url, target)
  return target
}

data class AnchorClickEvent(
  val href: String,
  val target: String? = null,
  val metaKey: Boolean = false,
  val ctrlKey: Boolean = false,
  val shiftKey: Boolean = false,
  val altKey: Boolean = false,
  val button: Int = 0,
  val defaultPrevented: Boolean = false,
)

fun handleAnchorClick(
  event: AnchorClickEvent,
  navigate: (String) -> Unit,
  currentOrigin: String? = null,
): Boolean {
  if (event.defaultPrevented) return false
  if (event.button != 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
  if (!event.target.isNullOrBlank() && event.target != "_self") return false
  if (!isInternalUrl(event.href, currentOrigin)) return false
  val path =
    if (currentOrigin != null && event.href.startsWith(currentOrigin, ignoreCase = true)) {
      event.href.substring(currentOrigin.length).ifEmpty { "/" }
    } else {
      event.href
    }
  navigate(path)
  return true
}

// --- Validation ---

private val emailRegex = Regex("^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$")
private val urlRegex = Regex("^(https?|ftp)://[^\\s/$.?#].[^\\s]*$", RegexOption.IGNORE_CASE)

fun isEmail(value: String): Boolean = emailRegex.matches(value.trim())

fun isUrl(value: String): Boolean = urlRegex.matches(value.trim())
