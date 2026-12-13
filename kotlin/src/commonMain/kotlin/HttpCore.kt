@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random
import kotlin.time.Clock

enum class HttpResponseType { Json, Text, Blob, ArrayBuffer }

data class RetryOptions(
  val maxRetries: Int = 2,
  val baseDelayMs: Long = 250L,
  val maxDelayMs: Long = 4_000L,
  val jitterFactor: Double = 0.25,
  val retryStatuses: Set<Int> = setOf(502, 503, 504),
)

val DEFAULT_RETRY_OPTIONS = RetryOptions()

data class HttpRequestConfig(
  val method: String = "GET",
  val url: String = "",
  val headers: Map<String, String> = emptyMap(),
  val params: Map<String, String?> = emptyMap(),
  val timeoutMs: Long? = null,
  val withCredentials: Boolean = false,
  val skipAuthGate: Boolean = false,
  val responseType: HttpResponseType = HttpResponseType.Json,
  val aborted: Boolean = false,
  val keepalive: Boolean = false,
  val data: JsonElement? = null,
  val rawBody: String? = null,
  val retry: RetryOptions? = null,
)

data class HttpResponse<T>(
  val data: T,
  val status: Int,
  val statusText: String = "",
  val headers: Map<String, String> = emptyMap(),
  val config: HttpRequestConfig = HttpRequestConfig(),
)

data class HttpAuthErrorEvent(
  val method: String,
  val url: String,
  val sentCredentials: Boolean,
)

fun interface HttpAuthRestore {
  suspend fun whenRestored()
}

data class HttpClientConfig(
  val baseURL: String = "",
  val defaultHeaders: Map<String, String> = emptyMap(),
  val timeoutMs: Long? = null,
  val withCredentials: Boolean = false,
  val authScheme: String = "Bearer",
  val retry: RetryOptions? = null,
)

class HttpError(
  message: String,
  val status: Int = 0,
  val response: HttpResponse<JsonElement?>? = null,
  val config: HttpRequestConfig? = null,
  val errorKey: String? = null,
  val aborted: Boolean = false,
  cause: Throwable? = null,
) : RuntimeException(message, cause)

fun isHttpError(error: Throwable?): Boolean = error is HttpError

fun isAuthFailure(error: Throwable?): Boolean = error is HttpError && (error.status == 401 || error.status == 403)

fun isNoResponse(error: Throwable?): Boolean = error is HttpError && error.status == 0

fun isAborted(error: Throwable?): Boolean = error is HttpError && error.aborted

fun serverErrorMessage(error: Throwable?): String? {
  val httpError = error as? HttpError ?: return null
  val data = httpError.response?.data as? JsonObject ?: return null
  val err = data["error"]?.let { if (it is JsonPrimitive) it.contentOrNull else null }
  if (!err.isNullOrBlank()) return err
  val msg = data["message"]?.let { if (it is JsonPrimitive) it.contentOrNull else null }
  if (!msg.isNullOrBlank()) return msg
  return null
}

private val urlCredentialPattern = Regex("""([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@\s]+)@""")
private val sensitiveQueryKeyPattern =
  Regex(
    """(^|[?&])(token|access_token|refresh_token|api_key|apikey|key|secret|password|passwd|auth|authorization|code|session|session_id|jwt)=([^&#]*)""",
    RegexOption.IGNORE_CASE,
  )

fun redactUrlCredentials(url: String): String {
  var result = urlCredentialPattern.replace(url) { "${it.groupValues[1]}[REDACTED]@" }
  result =
    sensitiveQueryKeyPattern.replace(result) { match ->
      "${match.groupValues[1]}${match.groupValues[2]}=[REDACTED]"
    }
  return result
}

fun redactHttpHeaders(headers: Map<String, String>): Map<String, String> {
  val sensitive = setOf("authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key", "x-auth-token")
  return headers.mapValues { (k, v) ->
    if (k.lowercase() in sensitive) "[REDACTED]" else v
  }
}

fun snapshotHttpErrorBody(
  body: JsonElement?,
  bytes: ByteArray? = null,
  contentType: String? = null,
): JsonElement? {
  if (bytes != null) {
    return buildJsonObject {
      put("binary", JsonPrimitive(true))
      put("byteLength", JsonPrimitive(bytes.size))
      if (contentType != null) put("contentType", JsonPrimitive(contentType))
    }
  }
  return body
}

fun snapshotHttpErrorResponse(response: HttpResponse<JsonElement?>): HttpResponse<JsonElement?> =
  response.copy(
    headers = redactHttpHeaders(response.headers),
    config =
      response.config.copy(
        url = redactUrlCredentials(response.config.url),
        headers = redactHttpHeaders(response.config.headers),
      ),
  )

fun joinBaseUrl(
  baseURL: String,
  path: String,
): String {
  if (path.startsWith("http://") || path.startsWith("https://") || path.startsWith("//")) {
    return path
  }
  val cleanBase = baseURL.trimEnd('/')
  if (cleanBase.isEmpty()) return path
  if (path.isEmpty()) return cleanBase
  val cleanPath = if (path.startsWith('/')) path else "/$path"
  if (cleanBase.endsWith("/api") && (cleanPath == "/api" || cleanPath.startsWith("/api/"))) {
    return cleanBase + cleanPath.removePrefix("/api")
  }
  return cleanBase + cleanPath
}

private fun mergeHeadersCaseInsensitive(
  base: Map<String, String>,
  overrides: Map<String, String>,
): Map<String, String> {
  val result = linkedMapOf<String, String>()
  val indexByLower = mutableMapOf<String, String>()

  fun putAll(source: Map<String, String>) {
    for ((k, v) in source) {
      val lower = k.lowercase()
      val existingKey = indexByLower[lower]
      if (existingKey != null && existingKey != k) {
        result.remove(existingKey)
      }
      indexByLower[lower] = k
      result[k] = v
    }
  }
  putAll(base)
  putAll(overrides)
  return result
}

private fun findHeaderCaseInsensitive(
  headers: Map<String, String>,
  name: String,
): String? = headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value

private fun appendQueryParams(
  url: String,
  params: Map<String, String?>,
): String {
  val entries = params.entries.filter { it.value != null }
  if (entries.isEmpty()) return url
  val query = entries.joinToString("&") { (k, v) -> "${encodeUrlPart(k)}=${encodeUrlPart(v.orEmpty())}" }
  val sep = if ('?' in url) "&" else "?"
  return "$url$sep$query"
}

private fun encodeUrlPart(value: String): String {
  val bytes = value.encodeToByteArray()
  val sb = StringBuilder(bytes.size)
  for (b in bytes) {
    val c = b.toInt() and 0xFF
    val unreserved =
      (c in 'a'.code..'z'.code) ||
        (c in 'A'.code..'Z'.code) ||
        (c in '0'.code..'9'.code) ||
        c == '-'.code ||
        c == '_'.code ||
        c == '.'.code ||
        c == '~'.code
    if (unreserved) {
      sb.append(c.toChar())
    } else {
      sb.append('%')
      sb.append(c.toString(16).uppercase().padStart(2, '0'))
    }
  }
  return sb.toString()
}

// --- Auth Gate ---

class AuthGateController(
  private val stallTimeoutMs: Long = 3_000L,
  private val onStall: (String) -> Unit = {},
) {
  private var gate: (suspend () -> Unit)? = null
  private var inFlight: CompletableDeferred<Unit>? = null
  private var activeBypassDepth = 0
  private var stalledForCurrentGate = false

  fun setAuthGate(fn: (suspend () -> Unit)?) {
    gate = fn
    inFlight = null
    stalledForCurrentGate = false
  }

  fun setAuthGate(restore: HttpAuthRestore?) {
    setAuthGate(restore?.let { r -> { r.whenRestored() } })
  }

  suspend fun awaitAuthGate(request: HttpRequestConfig? = null) {
    if (request?.skipAuthGate == true || activeBypassDepth > 0) return
    val currentGate = gate ?: return
    val existing = inFlight
    val deferred =
      if (existing != null) {
        existing
      } else {
        val created = CompletableDeferred<Unit>()
        inFlight = created
        activeBypassDepth++
        try {
          withTimeout(stallTimeoutMs) {
            currentGate()
          }
          created.complete(Unit)
        } catch (_: TimeoutCancellationException) {
          if (!stalledForCurrentGate) {
            stalledForCurrentGate = true
            onStall("Auth gate timed out after ${stallTimeoutMs}ms")
          }
          created.complete(Unit)
        } catch (t: Throwable) {
          if (t is CancellationException) throw t
          created.complete(Unit)
        } finally {
          activeBypassDepth--
          if (inFlight === created) {
            inFlight = null
          }
        }
        created
      }
    deferred.await()
  }
}

private val defaultAuthGate = AuthGateController()

fun setAuthGate(fn: (suspend () -> Unit)?) = defaultAuthGate.setAuthGate(fn)

fun setAuthGate(restore: HttpAuthRestore?) = defaultAuthGate.setAuthGate(restore)

suspend fun awaitAuthGate(request: HttpRequestConfig? = null) = defaultAuthGate.awaitAuthGate(request)

// --- Bounded Retry ---

fun isIdempotentRequest(config: HttpRequestConfig): Boolean {
  val method = config.method.uppercase()
  if (method in setOf("GET", "HEAD", "PUT", "DELETE", "OPTIONS")) return true
  if (method == "POST" || method == "PATCH") {
    return !findHeaderCaseInsensitive(config.headers, "Idempotency-Key").isNullOrBlank()
  }
  return false
}

fun isTransientConnectionError(error: Throwable?): Boolean {
  if (error == null) return false
  if (isAborted(error)) return false
  if (error is HttpError) return error.status == 0
  val msg = (error.message ?: "").lowercase()
  return "network" in msg || "timeout" in msg || "connection" in msg || "econnreset" in msg || "fetch failed" in msg
}

fun parseRetryAfter(
  headerValue: String?,
  nowMillis: Long = Clock.System.now().toEpochMilliseconds(),
): Long? {
  val trimmed = headerValue?.trim() ?: return null
  if (trimmed.isEmpty()) return null
  val seconds = trimmed.toLongOrNull()
  if (seconds != null) return (seconds.coerceAtLeast(0L)) * 1_000L
  val parsedMillis = parseHttpDateMillis(trimmed) ?: return null
  return (parsedMillis - nowMillis).coerceAtLeast(0L)
}

private fun parseHttpDateMillis(value: String): Long? {
  // RFC 7231 IMF-fixdate: "Wed, 21 Oct 2015 07:28:00 GMT"
  val regex = Regex("""^[A-Za-z]{3},\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT$""")
  val m = regex.matchEntire(value) ?: return null
  val day = m.groupValues[1].toIntOrNull() ?: return null
  val monthNames = listOf("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")
  val month = monthNames.indexOf(m.groupValues[2].lowercase()) + 1
  if (month == 0) return null
  val year = m.groupValues[3].toIntOrNull() ?: return null
  val hour = m.groupValues[4].toIntOrNull() ?: return null
  val minute = m.groupValues[5].toIntOrNull() ?: return null
  val second = m.groupValues[6].toIntOrNull() ?: return null
  return try {
    val iso =
      "${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}" +
        "T${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}:${second.toString().padStart(2, '0')}Z"
    kotlin.time.Instant
      .parse(iso)
      .toEpochMilliseconds()
  } catch (_: Throwable) {
    null
  }
}

fun shouldRetryRequest(
  config: HttpRequestConfig,
  error: Throwable,
  attempt: Int,
  options: RetryOptions = DEFAULT_RETRY_OPTIONS,
): Boolean {
  if (attempt >= options.maxRetries) return false
  if (isAborted(error)) return false
  if (!isIdempotentRequest(config)) return false
  if (error is HttpError) {
    if (error.status in options.retryStatuses) return true
    if (error.status == 0) return true
    return false
  }
  return isTransientConnectionError(error)
}

fun retryDelayMs(
  attempt: Int,
  retryAfterHeader: String? = null,
  options: RetryOptions = DEFAULT_RETRY_OPTIONS,
  nowMillis: Long = Clock.System.now().toEpochMilliseconds(),
  randomDouble: Double = Random.nextDouble(),
): Long {
  val parsedHeader = parseRetryAfter(retryAfterHeader, nowMillis)
  if (parsedHeader != null) return min(parsedHeader, options.maxDelayMs)
  val exp = (options.baseDelayMs * 2.0.pow(attempt.coerceAtLeast(0))).toLong()
  val capped = min(exp, options.maxDelayMs)
  val jitterRange = (capped * options.jitterFactor).toLong()
  if (jitterRange <= 0L) return capped
  val offset = ((randomDouble.coerceIn(0.0, 1.0) * 2.0 - 1.0) * jitterRange).toLong()
  return (capped + offset).coerceIn(0L, options.maxDelayMs)
}

// --- Envelope Unwrappers ---

private val paginationSiblingKeys =
  setOf(
    "total",
    "totalCount",
    "total_count",
    "count",
    "page",
    "pageSize",
    "page_size",
    "perPage",
    "per_page",
    "limit",
    "offset",
    "cursor",
    "nextCursor",
    "next_cursor",
    "prevCursor",
    "prev_cursor",
    "hasMore",
    "has_more",
    "pages",
    "totalPages",
    "total_pages",
    "meta",
    "pagination",
  )

fun unwrapList(value: JsonElement?): List<JsonElement> {
  if (value == null || value is JsonNull) return emptyList()
  if (value is JsonArray) return value.toList()
  if (value !is JsonObject) return emptyList()
  val directData = value["data"]
  if (directData is JsonArray) return directData.toList()
  if (directData is JsonObject) {
    val nested = unwrapListObject(directData)
    if (nested != null) return nested
  }
  return unwrapListObject(value) ?: emptyList()
}

private fun unwrapListObject(obj: JsonObject): List<JsonElement>? {
  val directData = obj["data"]
  if (directData is JsonArray) return directData.toList()
  val arrayEntries = obj.entries.filter { it.value is JsonArray }
  if (arrayEntries.size != 1) return null
  val (listKey, listValue) = arrayEntries.first()
  val otherKeys = obj.keys - listKey
  val countSiblings = setOf("${listKey}Count", "${listKey}_count")
  val allAllowed = otherKeys.all { it in paginationSiblingKeys || it in countSiblings }
  return if (allAllowed) (listValue as JsonArray).toList() else null
}

fun unwrapList(response: HttpResponse<JsonElement?>): List<JsonElement> = unwrapList(response.data)

fun unwrapSingle(value: JsonElement?): JsonObject? {
  if (value == null || value is JsonNull || value !is JsonObject) return null
  if (value.isEmpty()) return null
  if (value.keys == setOf("data")) {
    val inner = value["data"]
    return if (inner is JsonObject && inner.isNotEmpty()) inner else null
  }
  return value
}

fun unwrapSingle(response: HttpResponse<JsonElement?>): JsonObject? {
  val first = unwrapSingle(response.data) ?: return null
  if (first.keys == setOf("data")) {
    val inner = first["data"]
    return if (inner is JsonObject && inner.isNotEmpty()) inner else null
  }
  return first
}

// --- Keepalive Budget ---

const val KEEPALIVE_MAX_BODY_BYTES = 8 * 1024
const val KEEPALIVE_TOTAL_BUDGET_BYTES = 48 * 1024

class KeepaliveTracker(
  private val maxBodyBytes: Int = KEEPALIVE_MAX_BODY_BYTES,
  private val totalBudgetBytes: Int = KEEPALIVE_TOTAL_BUDGET_BYTES,
) {
  private var inFlight = 0

  fun bytesInFlight(): Int = inFlight

  fun requestBodyBytes(body: String?): Int = body?.encodeToByteArray()?.size ?: 0

  fun reserve(bodyBytes: Int): (() -> Unit)? {
    if (bodyBytes < 0 || bodyBytes > maxBodyBytes) return null
    if (inFlight + bodyBytes > totalBudgetBytes) return null
    inFlight += bodyBytes
    var released = false
    return {
      if (!released) {
        released = true
        inFlight = (inFlight - bodyBytes).coerceAtLeast(0)
      }
    }
  }
}

private val defaultKeepalive = KeepaliveTracker()

fun requestBodyBytes(body: String?): Int = defaultKeepalive.requestBodyBytes(body)

fun keepaliveBytesInFlight(): Int = defaultKeepalive.bytesInFlight()

fun reserveKeepalive(bodyBytes: Int): (() -> Unit)? = defaultKeepalive.reserve(bodyBytes)

// --- Streaming UTF-8 Decoder (preserving multibyte boundaries across chunks) ---

fun decodeStreamingBody(chunks: Iterable<ByteArray>): List<String> {
  val output = mutableListOf<String>()
  var pending = ByteArray(0)
  for (chunk in chunks) {
    if (chunk.isEmpty()) continue
    val combined =
      if (pending.isEmpty()) {
        chunk
      } else {
        ByteArray(pending.size + chunk.size).also {
          pending.copyInto(it, 0)
          chunk.copyInto(it, pending.size)
        }
      }
    val splitAt = findUtf8SafeSplitIndex(combined)
    if (splitAt > 0) {
      output += combined.copyOfRange(0, splitAt).decodeToString()
    }
    pending = if (splitAt < combined.size) combined.copyOfRange(splitAt, combined.size) else ByteArray(0)
  }
  if (pending.isNotEmpty()) {
    output += pending.decodeToString()
  }
  return output
}

private fun findUtf8SafeSplitIndex(bytes: ByteArray): Int {
  val len = bytes.size
  if (len == 0) return 0
  // Inspect up to the last 3 bytes for an incomplete multi-byte UTF-8 sequence.
  var i = len - 1
  var trailCount = 0
  while (i >= 0 && trailCount < 3 && (bytes[i].toInt() and 0xC0) == 0x80) {
    trailCount++
    i--
  }
  if (i < 0) return len
  val lead = bytes[i].toInt() and 0xFF
  val expectedLen =
    when {
      (lead and 0x80) == 0 -> 1
      (lead and 0xE0) == 0xC0 -> 2
      (lead and 0xF0) == 0xE0 -> 3
      (lead and 0xF8) == 0xF0 -> 4
      else -> 1
    }
  val available = len - i
  return if (available < expectedLen) i else len
}

// --- AppHttpClient Interface & FetchHttpClient ---

fun interface HttpRequestInterceptor {
  suspend fun intercept(config: HttpRequestConfig): HttpRequestConfig
}

fun interface HttpResponseInterceptor {
  suspend fun intercept(response: HttpResponse<JsonElement?>): HttpResponse<JsonElement?>
}

fun interface HttpErrorInterceptor {
  suspend fun intercept(error: HttpError): HttpError
}

data class RawHttpResponse(
  val status: Int,
  val statusText: String = "",
  val headers: Map<String, String> = emptyMap(),
  val bodyText: String = "",
  val bodyBytes: ByteArray? = null,
)

fun interface RawHttpExecutor {
  suspend fun execute(config: HttpRequestConfig): RawHttpResponse
}

interface AppHttpClient {
  val baseURL: String

  suspend fun request(config: HttpRequestConfig): HttpResponse<JsonElement?>

  suspend fun get(
    url: String,
    config: HttpRequestConfig = HttpRequestConfig(),
  ): HttpResponse<JsonElement?> = request(config.copy(method = "GET", url = url))

  suspend fun post(
    url: String,
    data: JsonElement? = null,
    config: HttpRequestConfig = HttpRequestConfig(),
  ): HttpResponse<JsonElement?> = request(config.copy(method = "POST", url = url, data = data))

  suspend fun put(
    url: String,
    data: JsonElement? = null,
    config: HttpRequestConfig = HttpRequestConfig(),
  ): HttpResponse<JsonElement?> = request(config.copy(method = "PUT", url = url, data = data))

  suspend fun patch(
    url: String,
    data: JsonElement? = null,
    config: HttpRequestConfig = HttpRequestConfig(),
  ): HttpResponse<JsonElement?> = request(config.copy(method = "PATCH", url = url, data = data))

  suspend fun delete(
    url: String,
    config: HttpRequestConfig = HttpRequestConfig(),
  ): HttpResponse<JsonElement?> = request(config.copy(method = "DELETE", url = url))

  fun addRequestInterceptor(interceptor: HttpRequestInterceptor): () -> Unit

  fun addResponseInterceptor(interceptor: HttpResponseInterceptor): () -> Unit

  fun addErrorInterceptor(interceptor: HttpErrorInterceptor): () -> Unit

  fun setAuthToken(token: String?)

  fun getAuthToken(): String?

  fun setAuthTokenResolver(resolver: (() -> String?)?)

  fun onAuthError(listener: (HttpAuthErrorEvent) -> Unit): () -> Unit
}

class FetchHttpClient(
  private val clientConfig: HttpClientConfig = HttpClientConfig(),
  private val executor: RawHttpExecutor,
  private val authGate: AuthGateController = defaultAuthGate,
  private val delayFn: suspend (Long) -> Unit = { delay(it) },
) : AppHttpClient {
  override val baseURL: String get() = clientConfig.baseURL
  private val requestInterceptors = mutableListOf<HttpRequestInterceptor>()
  private val responseInterceptors = mutableListOf<HttpResponseInterceptor>()
  private val errorInterceptors = mutableListOf<HttpErrorInterceptor>()
  private val authErrorListeners = mutableListOf<(HttpAuthErrorEvent) -> Unit>()
  private var staticToken: String? = null
  private var tokenResolver: (() -> String?)? = null

  override fun addRequestInterceptor(interceptor: HttpRequestInterceptor): () -> Unit {
    requestInterceptors += interceptor
    return { requestInterceptors.remove(interceptor) }
  }

  override fun addResponseInterceptor(interceptor: HttpResponseInterceptor): () -> Unit {
    responseInterceptors += interceptor
    return { responseInterceptors.remove(interceptor) }
  }

  override fun addErrorInterceptor(interceptor: HttpErrorInterceptor): () -> Unit {
    errorInterceptors += interceptor
    return { errorInterceptors.remove(interceptor) }
  }

  override fun setAuthToken(token: String?) {
    staticToken = token
  }

  override fun getAuthToken(): String? = tokenResolver?.invoke() ?: staticToken

  override fun setAuthTokenResolver(resolver: (() -> String?)?) {
    tokenResolver = resolver
  }

  override fun onAuthError(listener: (HttpAuthErrorEvent) -> Unit): () -> Unit {
    authErrorListeners += listener
    return { authErrorListeners.remove(listener) }
  }

  override suspend fun request(config: HttpRequestConfig): HttpResponse<JsonElement?> {
    if (!config.skipAuthGate) {
      authGate.awaitAuthGate(config)
    }
    var merged =
      config.copy(
        url = appendQueryParams(joinBaseUrl(clientConfig.baseURL, config.url), config.params),
        headers = mergeHeadersCaseInsensitive(clientConfig.defaultHeaders, config.headers),
        timeoutMs = config.timeoutMs ?: clientConfig.timeoutMs,
        withCredentials = config.withCredentials || clientConfig.withCredentials,
        retry = config.retry ?: clientConfig.retry,
      )
    val resolvedToken = getAuthToken()
    val hasAuthHeader = findHeaderCaseInsensitive(merged.headers, "Authorization") != null
    if (!resolvedToken.isNullOrBlank() && !hasAuthHeader) {
      merged =
        merged.copy(
          headers = mergeHeadersCaseInsensitive(merged.headers, mapOf("Authorization" to "${clientConfig.authScheme} $resolvedToken")),
        )
    }
    for (interceptor in requestInterceptors.toList()) {
      merged = interceptor.intercept(merged)
    }
    val sentCredentials =
      merged.withCredentials || findHeaderCaseInsensitive(merged.headers, "Authorization") != null

    val retryOptions = merged.retry
    var attempt = 0
    while (true) {
      try {
        if (merged.aborted) {
          throw HttpError(
            message = "Request aborted",
            status = 0,
            config = merged.copy(url = redactUrlCredentials(merged.url), headers = redactHttpHeaders(merged.headers)),
            errorKey = "http.error.aborted",
            aborted = true,
          )
        }
        val raw =
          if (merged.timeoutMs != null) {
            try {
              withTimeout(merged.timeoutMs) { executor.execute(merged) }
            } catch (timeout: TimeoutCancellationException) {
              throw HttpError(
                message = "Request timed out",
                status = 0,
                config = merged.copy(url = redactUrlCredentials(merged.url), headers = redactHttpHeaders(merged.headers)),
                errorKey = "http.error.timeout",
                aborted = true,
                cause = timeout,
              )
            }
          } else {
            executor.execute(merged)
          }

        val contentType = findHeaderCaseInsensitive(raw.headers, "Content-Type")?.lowercase().orEmpty()
        val parsedBody: JsonElement? = parseResponseBody(raw, merged.responseType, contentType)
        val response =
          HttpResponse(
            data = parsedBody,
            status = raw.status,
            statusText = raw.statusText,
            headers = raw.headers,
            config = merged,
          )

        if (raw.status in 200..299 && merged.responseType == HttpResponseType.Json && "text/html" in contentType) {
          throw HttpError(
            message = "Expected JSON response but received text/html",
            status = raw.status,
            response = snapshotHttpErrorResponse(response),
            config = response.config.copy(url = redactUrlCredentials(merged.url), headers = redactHttpHeaders(merged.headers)),
            errorKey = "http.error.unexpectedHtml",
          )
        }

        if (raw.status !in 200..299) {
          if (raw.status == 401) {
            val evt = HttpAuthErrorEvent(merged.method, redactUrlCredentials(merged.url), sentCredentials)
            authErrorListeners.toList().forEach { it(evt) }
          }
          val sanitized = snapshotHttpErrorResponse(response)
          throw HttpError(
            message = serverErrorMessage(HttpError("", raw.status, sanitized)) ?: "HTTP ${raw.status} ${raw.statusText}".trim(),
            status = raw.status,
            response = sanitized,
            config = sanitized.config,
            errorKey = "http.error.status.${raw.status}",
          )
        }

        var finalResponse = response
        for (interceptor in responseInterceptors.toList()) {
          finalResponse = interceptor.intercept(finalResponse)
        }
        return finalResponse
      } catch (t: Throwable) {
        if (t is CancellationException && t !is TimeoutCancellationException) throw t
        val httpError =
          if (t is HttpError) {
            t
          } else {
            HttpError(
              message = t.message ?: "Network error",
              status = 0,
              config = merged.copy(url = redactUrlCredentials(merged.url), headers = redactHttpHeaders(merged.headers)),
              errorKey = "http.error.network",
              cause = t,
            )
          }
        if (retryOptions != null && shouldRetryRequest(merged, httpError, attempt, retryOptions)) {
          val retryAfter = findHeaderCaseInsensitive(httpError.response?.headers.orEmpty(), "Retry-After")
          val waitMs = retryDelayMs(attempt, retryAfter, retryOptions)
          attempt++
          if (waitMs > 0L) delayFn(waitMs)
          continue
        }
        var processed = httpError
        for (interceptor in errorInterceptors.toList()) {
          processed = interceptor.intercept(processed)
        }
        throw processed
      }
    }
  }

  private fun parseResponseBody(
    raw: RawHttpResponse,
    type: HttpResponseType,
    contentType: String,
  ): JsonElement? =
    when (type) {
      HttpResponseType.Text -> JsonPrimitive(raw.bodyText)
      HttpResponseType.Blob, HttpResponseType.ArrayBuffer ->
        snapshotHttpErrorBody(null, raw.bodyBytes ?: raw.bodyText.encodeToByteArray(), contentType.ifEmpty { null })
      HttpResponseType.Json -> {
        val text = raw.bodyText.trim()
        if (text.isEmpty()) {
          null
        } else {
          try {
            Json.parseToJsonElement(text)
          } catch (_: Throwable) {
            JsonPrimitive(raw.bodyText)
          }
        }
      }
    }
}

fun createFetchClient(
  config: HttpClientConfig = HttpClientConfig(),
  executor: RawHttpExecutor,
  authGate: AuthGateController = defaultAuthGate,
  delayFn: suspend (Long) -> Unit = { delay(it) },
): AppHttpClient = FetchHttpClient(config, executor, authGate, delayFn)

// --- Registry Key & Facade ---

val httpClientKey = Key<AppHttpClient>("http-client")

fun Registry.setHttpClient(client: AppHttpClient) = bond(httpClientKey, client)

fun Registry.hasHttpClient(): Boolean = isBonded(httpClientKey)

fun Registry.getHttpClient(): AppHttpClient = getProvider(httpClientKey)

fun Registry.setAuthTokenSource(resolver: (() -> String?)?) {
  get(httpClientKey)?.setAuthTokenResolver(resolver)
}

fun fetchStream(
  scope: CoroutineScope,
  chunks: Iterable<ByteArray>,
  onText: (String) -> Unit,
  onComplete: () -> Unit = {},
) = scope.launch {
  for (piece in decodeStreamingBody(chunks)) {
    onText(piece)
  }
  onComplete()
}
