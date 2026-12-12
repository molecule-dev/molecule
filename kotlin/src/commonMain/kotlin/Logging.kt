@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule
import io.ktor.client.HttpClient
import io.ktor.client.request.headers
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.http.decodeURLPart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.time.Clock

private const val MASKED = "[REDACTED]"
private val sensitiveWords = "token auth session secret password passwd key code signature sig jwt bearer credential".split(' ').toSet()
private val allowedFields = setOf("errorkey", "i18nkey", "errorcode", "i18ncode", "statuscode")
private val compactNames =
  setOf(
    "authorization",
    "proxyauthorization",
    "cookie",
    "setcookie",
    "setcookie2",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "clientsecret",
    "apikey",
  )
private val boundary = Regex("([a-z0-9])([A-Z])")
private val acronym = Regex("([A-Z]+)([A-Z][a-z])")
private val separators = Regex("[^a-z0-9]+")

internal fun sensitive(field: String): Boolean {
  val decoded = runCatching { field.decodeURLPart() }.getOrDefault(field)
  val compact = decoded.lowercase().replace(separators, "")
  if (compact in allowedFields) return false
  if (compact in compactNames) return true
  return decoded
    .replace(boundary, "$1 $2")
    .replace(acronym, "$1 $2")
    .lowercase()
    .split(separators)
    .any { it in sensitiveWords }
}

private val userInfo = Regex("""//[^/?#\s]*@""")
private val parameters = Regex("""(^|[?#&;\s])([^=?#&;\s]+)=([^&#;\s]*)""")
private val headersPattern = Regex("""(^|\n)([ \t]*)([\w-]+):[ \t]*([^\r\n]*)""")
private val bearer = Regex("""\bBearer\s+[^\s,;]+""", RegexOption.IGNORE_CASE)

fun redactLogText(value: String): String {
  val text =
    value.replace(userInfo, "//$MASKED@").replace(headersPattern) {
      val (_, start, space, key) = it.groupValues
      if (sensitive(key)) "$start$space$key: $MASKED" else it.value
    }
  return text
    .replace(parameters) {
      val (_, start, key) = it.groupValues
      if (sensitive(key)) "$start$key=$MASKED" else it.value
    }.replace(bearer, "Bearer $MASKED")
}

fun redactLogData(value: JsonElement): JsonElement =
  when (value) {
    is JsonObject -> JsonObject(value.mapValues { (key, child) -> if (sensitive(key)) JsonPrimitive(MASKED) else redactLogData(child) })
    is JsonArray -> JsonArray(value.map { redactLogData(it) })
    is JsonPrimitive -> if (value.isString) JsonPrimitive(redactLogText(value.content)) else value
  }

enum class LogLevel { Trace, Debug, Info, Warn, Error, Silent }

data class LogEntry(
  val level: LogLevel,
  val message: String,
  val logger: String? = null,
  val context: JsonObject = JsonObject(emptyMap()),
  val args: List<JsonElement> = emptyList(),
  val timestamp: String = Clock.System.now().toString(),
) {
  fun snapshot() =
    copy(
      message = redactLogText(message),
      context = redactLogData(context) as JsonObject,
      args =
        args.map {
          redactLogData(it)
        },
      logger = logger?.let { redactLogText(it) },
    )

  fun format() = "$timestamp ${level.name.uppercase()}${logger?.let{"[$it]"}.orEmpty()}: $message"

  fun json() =
    buildJsonObject {
      put("level", level.name.lowercase())
      put("message", message)
      put("timestamp", timestamp)
      if (logger != null) put("logger", logger)
      put("context", context)
      put("args", JsonArray(args))
    }
}

fun interface LogTransport {
  fun write(entry: LogEntry)
}

class LogProvider(
  var level: LogLevel = LogLevel.Info,
  private val output: (String) -> Unit = { println(it) },
) {
  var enabled = true
  private val transports = mutableSetOf<LogTransport>()
  private val named = mutableMapOf<String?, Logger>()

  fun addTransport(sink: LogTransport): () -> Unit {
    transports.add(sink)
    return { transports.remove(sink) }
  }

  fun getLogger(name: String? = null) = named.getOrPut(name) { Logger(this, name) }

  fun createLogger(
    name: String? = null,
    context: JsonObject = JsonObject(emptyMap()),
  ) = Logger(this, name, context)

  internal fun publish(
    entry: LogEntry,
    extra: Set<LogTransport>,
  ) {
    output(entry.format())
    for (sink in transports + extra) {
      try {
        sink.write(entry.snapshot())
      } catch (_: Exception) {
        // A broken optional transport must not suppress the other sinks.
      }
    }
  }
}

class Logger internal constructor(
  private val provider: LogProvider,
  val name: String?,
  private val context: JsonObject = JsonObject(emptyMap()),
) {
  var level: LogLevel? = null
  private val transports = mutableSetOf<LogTransport>()

  fun addTransport(sink: LogTransport): () -> Unit {
    transports.add(sink)
    return { removeTransport(sink) }
  }

  fun removeTransport(sink: LogTransport) {
    transports.remove(sink)
  }

  fun child(
    label: String,
    fields: JsonObject = JsonObject(emptyMap()),
  ) = Logger(
    provider,
    listOfNotNull(name, label).joinToString(":"),
    JsonObject(context + fields),
  ).also {
    it.level = level
    it.transports.addAll(transports)
  }

  fun withContext(fields: JsonObject) =
    Logger(provider, name, JsonObject(context + fields)).also {
      it.level = level
      it.transports.addAll(transports)
    }

  fun log(
    severity: LogLevel,
    message: String,
    vararg args: JsonElement,
  ) {
    if (!provider.enabled || severity == LogLevel.Silent || severity < (level ?: provider.level)) return
    provider.publish(LogEntry(severity, message, name, context, args.toList()).snapshot(), transports)
  }

  fun trace(
    message: String,
    vararg args: JsonElement,
  ) = log(LogLevel.Trace, message, *args)

  fun debug(
    message: String,
    vararg args: JsonElement,
  ) = log(LogLevel.Debug, message, *args)

  fun info(
    message: String,
    vararg args: JsonElement,
  ) = log(LogLevel.Info, message, *args)

  fun warn(
    message: String,
    vararg args: JsonElement,
  ) = log(LogLevel.Warn, message, *args)

  fun error(
    message: String,
    vararg args: JsonElement,
  ) = log(LogLevel.Error, message, *args)

  fun error(error: Throwable) = error(error.message ?: error::class.simpleName.orEmpty(), JsonPrimitive(error.stackTraceToString()))
}

class BufferedLogTransport(
  private val scope: CoroutineScope,
  private val minLevel: LogLevel = LogLevel.Warn,
  private val batchSize: Int = 10,
  private val intervalMs: Long = 5000,
  private val send: suspend (List<LogEntry>) -> Unit,
) : LogTransport {
  private val queue = mutableListOf<LogEntry>()
  private var timer: Job? = null

  init {
    require(batchSize > 0 && intervalMs > 0)
  }

  override fun write(entry: LogEntry) {
    if (entry.level < minLevel || entry.level == LogLevel.Silent) return
    queue.add(entry.snapshot())
    if (queue.size >= batchSize) {
      flush()
    } else if (timer == null) {
      timer =
        scope.launch {
          delay(intervalMs)
          timer = null
          flush()
        }
    }
  }

  fun flush(): Job? {
    timer?.cancel()
    timer = null
    if (queue.isEmpty()) return null
    val batch = queue.toList()
    queue.clear()
    return scope.launch {
      try {
        send(batch)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        // Avoid recursively logging a failure in the logging backend.
      }
    }
  }
}

fun remoteLogs(
  scope: CoroutineScope,
  client: HttpClient,
  url: String,
  headers: Map<String, String> = emptyMap(),
  minLevel: LogLevel = LogLevel.Warn,
  batchSize: Int = 10,
  intervalMs: Long = 5000,
) = BufferedLogTransport(scope, minLevel, batchSize, intervalMs) { batch ->
  client.post(url) {
    contentType(ContentType.Application.Json)
    headers { headers.forEach { (key, value) -> append(key, value) } }
    setBody(buildJsonObject { put("logs", JsonArray(batch.map { it.json() })) }.toString())
  }
}
