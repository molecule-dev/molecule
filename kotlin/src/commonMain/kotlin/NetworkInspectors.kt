package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

// ============================================================================
// HTTP Inspector Model, Filtering, cURL Export, Diff & Compose UI
// ============================================================================

enum class HttpInspectorMethod(
  val wire: String,
) {
  Get("GET"),
  Post("POST"),
  Put("PUT"),
  Patch("PATCH"),
  Delete("DELETE"),
  Head("HEAD"),
  Options("OPTIONS"),
  ;

  val supportsBody: Boolean
    get() = this != Get && this != Head

  companion object {
    fun fromWire(value: String?): HttpInspectorMethod? = entries.firstOrNull { it.wire.equals(value, ignoreCase = true) }
  }
}

data class HttpInspectorHeader(
  val key: String,
  val value: String,
)

data class HttpInspectorRequest(
  val id: String = "",
  val method: HttpInspectorMethod = HttpInspectorMethod.Get,
  val url: String = "",
  val headers: List<HttpInspectorHeader> = emptyList(),
  val body: String = "",
  val timestampMs: Long = 0L,
)

data class HttpInspectorResponse(
  val statusCode: Int,
  val statusText: String? = null,
  val durationMs: Long? = null,
  val body: String = "",
  val headers: List<HttpInspectorHeader> = emptyList(),
)

data class HttpInspectorEntry(
  val request: HttpInspectorRequest,
  val response: HttpInspectorResponse? = null,
)

data class HttpInspectorFilter(
  val query: String = "",
  val methods: Set<HttpInspectorMethod> = emptySet(),
  val statusMin: Int? = null,
  val statusMax: Int? = null,
  val onlyErrors: Boolean = false,
)

fun httpStatusTone(statusCode: Int): Tone =
  when {
    statusCode < 300 -> Tone.Success
    statusCode < 400 -> Tone.Info
    statusCode < 500 -> Tone.Warning
    else -> Tone.Error
  }

fun filterHttpEntries(
  entries: List<HttpInspectorEntry>,
  filter: HttpInspectorFilter,
): List<HttpInspectorEntry> {
  val q = filter.query.trim().lowercase()
  return entries.filter { entry ->
    if (filter.methods.isNotEmpty() && entry.request.method !in filter.methods) return@filter false
    val status = entry.response?.statusCode
    if (filter.onlyErrors && (status == null || status < 400)) return@filter false
    if (filter.statusMin != null && (status == null || status < filter.statusMin)) return@filter false
    if (filter.statusMax != null && (status == null || status > filter.statusMax)) return@filter false
    if (q.isNotEmpty()) {
      val matchesUrl =
        entry.request.url
          .lowercase()
          .contains(q)
      val matchesReqBody =
        entry.request.body
          .lowercase()
          .contains(q)
      val matchesReqHeader =
        entry.request.headers.any { it.key.lowercase().contains(q) || it.value.lowercase().contains(q) }
      val matchesResBody =
        entry.response
          ?.body
          ?.lowercase()
          ?.contains(q) == true
      if (!matchesUrl && !matchesReqBody && !matchesReqHeader && !matchesResBody) return@filter false
    }
    true
  }
}

private fun shellQuote(value: String): String = "'${value.replace("'", "'\\''")}'"

fun exportRequestAsCurl(request: HttpInspectorRequest): String {
  val parts = mutableListOf("curl", "-X", request.method.wire, shellQuote(request.url))
  for (header in request.headers) {
    val k = header.key.trim()
    if (k.isNotEmpty()) {
      parts.add("-H")
      parts.add(shellQuote("$k: ${header.value}"))
    }
  }
  if (request.method.supportsBody && request.body.isNotEmpty()) {
    parts.add("--data-raw")
    parts.add(shellQuote(request.body))
  }
  return parts.joinToString(" ")
}

enum class InspectorDiffKind {
  Equal,
  Added,
  Removed,
}

data class InspectorDiffLine(
  val kind: InspectorDiffKind,
  val text: String,
)

data class HttpResponseDiff(
  val statusChanged: Boolean,
  val leftStatus: Int,
  val rightStatus: Int,
  val addedHeaders: List<HttpInspectorHeader>,
  val removedHeaders: List<HttpInspectorHeader>,
  val changedHeaders: List<Pair<HttpInspectorHeader, HttpInspectorHeader>>,
  val bodyDiff: List<InspectorDiffLine>,
)

fun diffTextLines(
  left: String,
  right: String,
): List<InspectorDiffLine> {
  val a = if (left.isEmpty()) emptyList() else left.split('\n')
  val b = if (right.isEmpty()) emptyList() else right.split('\n')
  val m = a.size
  val n = b.size
  val dp = Array(m + 1) { IntArray(n + 1) }
  for (i in m - 1 downTo 0) {
    for (j in n - 1 downTo 0) {
      dp[i][j] =
        if (a[i] == b[j]) {
          dp[i + 1][j + 1] + 1
        } else {
          maxOf(dp[i + 1][j], dp[i][j + 1])
        }
    }
  }
  val result = mutableListOf<InspectorDiffLine>()
  var i = 0
  var j = 0
  while (i < m && j < n) {
    when {
      a[i] == b[j] -> {
        result.add(InspectorDiffLine(InspectorDiffKind.Equal, a[i]))
        i++
        j++
      }
      dp[i + 1][j] >= dp[i][j + 1] -> {
        result.add(InspectorDiffLine(InspectorDiffKind.Removed, a[i]))
        i++
      }
      else -> {
        result.add(InspectorDiffLine(InspectorDiffKind.Added, b[j]))
        j++
      }
    }
  }
  while (i < m) {
    result.add(InspectorDiffLine(InspectorDiffKind.Removed, a[i]))
    i++
  }
  while (j < n) {
    result.add(InspectorDiffLine(InspectorDiffKind.Added, b[j]))
    j++
  }
  return result
}

fun diffHttpResponses(
  left: HttpInspectorResponse,
  right: HttpInspectorResponse,
): HttpResponseDiff {
  val leftMap = left.headers.associateBy { it.key.lowercase() }
  val rightMap = right.headers.associateBy { it.key.lowercase() }
  val added = right.headers.filter { it.key.lowercase() !in leftMap }
  val removed = left.headers.filter { it.key.lowercase() !in rightMap }
  val changed =
    left.headers.mapNotNull { lh ->
      val rh = rightMap[lh.key.lowercase()]
      if (rh != null && rh.value != lh.value) lh to rh else null
    }
  return HttpResponseDiff(
    statusChanged = left.statusCode != right.statusCode,
    leftStatus = left.statusCode,
    rightStatus = right.statusCode,
    addedHeaders = added,
    removedHeaders = removed,
    changedHeaders = changed,
    bodyDiff = diffTextLines(left.body, right.body),
  )
}

@Composable
fun MoleculeHttpInspector(
  method: HttpInspectorMethod,
  onMethodChange: (HttpInspectorMethod) -> Unit,
  url: String,
  onUrlChange: (String) -> Unit,
  headers: List<HttpInspectorHeader>,
  onHeadersChange: (List<HttpInspectorHeader>) -> Unit,
  body: String,
  onBodyChange: (String) -> Unit,
  onSend: () -> Unit,
  modifier: Modifier = Modifier,
  sending: Boolean = false,
  response: HttpInspectorResponse? = null,
  onExportCurl: ((String) -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  val methods = HttpInspectorMethod.entries
  val methodLabel = t("httpInspector.methodLabel", "HTTP method")
  val urlLabel = t("httpInspector.urlLabel", "URL")
  val sendLabel =
    if (sending) {
      t("httpInspector.sending", "Sending…")
    } else {
      t("httpInspector.send", "Send")
    }
  Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Column(modifier = Modifier.semantics { contentDescription = methodLabel }) {
        MoleculeSelect(
          label = method.wire,
          options = methods.map { it.wire },
          select = { idx -> onMethodChange(methods[idx]) },
        )
      }
      OutlinedTextField(
        value = url,
        onValueChange = onUrlChange,
        modifier = Modifier.weight(1f),
        singleLine = true,
        label = { Text(urlLabel) },
        placeholder = { Text("https://api.example.com/v1/resources") },
      )
      Button(onClick = onSend, enabled = !sending) {
        Text(sendLabel)
      }
      if (onExportCurl != null) {
        OutlinedButton(
          onClick = {
            val curl =
              exportRequestAsCurl(
                HttpInspectorRequest(method = method, url = url, headers = headers, body = body),
              )
            onExportCurl(curl)
          },
        ) {
          Text(t("httpInspector.exportCurl", "Copy cURL"))
        }
      }
    }

    Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      Text(
        text = t("httpInspector.headers", "Headers"),
        style = MaterialTheme.typography.labelLarge,
      )
      headers.forEachIndexed { index, header ->
        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(gap / 2),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          OutlinedTextField(
            value = header.key,
            onValueChange = { nextKey ->
              val updated = headers.toMutableList()
              updated[index] = header.copy(key = nextKey)
              onHeadersChange(updated)
            },
            modifier = Modifier.weight(1f),
            singleLine = true,
            placeholder = { Text(t("httpInspector.headerPlaceholder", "Header")) },
          )
          OutlinedTextField(
            value = header.value,
            onValueChange = { nextValue ->
              val updated = headers.toMutableList()
              updated[index] = header.copy(value = nextValue)
              onHeadersChange(updated)
            },
            modifier = Modifier.weight(1f),
            singleLine = true,
            placeholder = { Text(t("httpInspector.valuePlaceholder", "Value")) },
          )
          TextButton(
            onClick = { onHeadersChange(headers.filterIndexed { i, _ -> i != index }) },
            modifier = Modifier.semantics { contentDescription = "Remove header $index" },
          ) {
            Text("×")
          }
        }
      }
      TextButton(onClick = { onHeadersChange(headers + HttpInspectorHeader("", "")) }) {
        Text("+ ${t("httpInspector.addHeader", "Add header")}")
      }
    }

    if (method.supportsBody) {
      Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        Text(
          text = t("httpInspector.body", "Body"),
          style = MaterialTheme.typography.labelLarge,
        )
        OutlinedTextField(
          value = body,
          onValueChange = onBodyChange,
          modifier = Modifier.fillMaxWidth(),
          minLines = 4,
          placeholder = { Text("{\"key\": \"value\"}") },
          textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = moleculeFont(FontRole.Mono)),
        )
      }
    }

    if (response != null) {
      Surface(
        modifier = Modifier.fillMaxWidth(),
        color = MaterialTheme.colorScheme.surfaceVariant,
        shape = MaterialTheme.shapes.small,
      ) {
        Column(modifier = Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
          Row(
            horizontalArrangement = Arrangement.spacedBy(gap),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            val statusLabel =
              if (response.statusText.isNullOrBlank()) {
                response.statusCode.toString()
              } else {
                "${response.statusCode} ${response.statusText}"
              }
            MoleculeStatusBadge(label = statusLabel, kind = httpStatusTone(response.statusCode))
            response.durationMs?.let { ms ->
              Text("${ms}ms", style = MaterialTheme.typography.labelSmall)
            }
          }
          Text(
            text = response.body,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = moleculeFont(FontRole.Mono)),
          )
        }
      }
    }
  }
}

// ============================================================================
// Webhook Inspector Model, Pure KMP HMAC-SHA256, Replay & Compose UI
// ============================================================================

enum class WebhookDeliveryStatus(
  val wire: String,
) {
  Success("success"),
  Failure("failure"),
  Pending("pending"),
  ;

  companion object {
    fun fromWire(value: String?): WebhookDeliveryStatus = entries.firstOrNull { it.wire == value } ?: Pending
  }
}

data class WebhookEndpoint(
  val id: String,
  val url: String,
  val events: List<String> = emptyList(),
  val secret: String? = null,
  val active: Boolean = true,
  val description: String = "",
)

data class WebhookDelivery(
  val id: String,
  val eventType: String,
  val timestamp: String,
  val statusCode: Int,
  val status: WebhookDeliveryStatus,
  val durationMs: Long? = null,
  val requestBody: Any? = null,
  val responseBody: Any? = null,
  val attempt: Int? = null,
  val endpointId: String? = null,
  val signatureHeader: String? = null,
)

data class WebhookReplayRequest(
  val deliveryId: String,
  val endpointUrl: String,
  val eventType: String,
  val payload: String,
  val attempt: Int,
  val headers: List<HttpInspectorHeader> = emptyList(),
)

fun webhookStatusTone(status: WebhookDeliveryStatus): Tone =
  when (status) {
    WebhookDeliveryStatus.Success -> Tone.Success
    WebhookDeliveryStatus.Failure -> Tone.Error
    WebhookDeliveryStatus.Pending -> Tone.Warning
  }

private val prettyInspectorJson = Json { prettyPrint = true }

fun formatWebhookPayload(value: Any?): String =
  when (value) {
    null -> ""
    is String -> value
    is JsonElement -> prettyInspectorJson.encodeToString(JsonElement.serializer(), value)
    else -> value.toString()
  }

private val SHA256_K =
  intArrayOf(
    0x428a2f98,
    0x71374491,
    0xb5c0fbcf.toInt(),
    0xe9b5dba5.toInt(),
    0x3956c25b,
    0x59f111f1,
    0x923f82a4.toInt(),
    0xab1c5ed5.toInt(),
    0xd807aa98.toInt(),
    0x12835b01,
    0x243185be,
    0x550c7dc3,
    0x72be5d74,
    0x80deb1fe.toInt(),
    0x9bdc06a7.toInt(),
    0xc19bf174.toInt(),
    0xe49b69c1.toInt(),
    0xefbe4786.toInt(),
    0x0fc19dc6,
    0x240ca1cc,
    0x2de92c6f,
    0x4a7484aa,
    0x5cb0a9dc,
    0x76f988da,
    0x983e5152.toInt(),
    0xa831c66d.toInt(),
    0xb00327c8.toInt(),
    0xbf597fc7.toInt(),
    0xc6e00bf3.toInt(),
    0xd5a79147.toInt(),
    0x06ca6351,
    0x14292967,
    0x27b70a85,
    0x2e1b2138,
    0x4d2c6dfc,
    0x53380d13,
    0x650a7354,
    0x766a0abb,
    0x81c2c92e.toInt(),
    0x92722c85.toInt(),
    0xa2bfe8a1.toInt(),
    0xa81a664b.toInt(),
    0xc24b8b70.toInt(),
    0xc76c51a3.toInt(),
    0xd192e819.toInt(),
    0xd6990624.toInt(),
    0xf40e3585.toInt(),
    0x106aa070,
    0x19a4c116,
    0x1e376c08,
    0x2748774c,
    0x34b0bcb5,
    0x391c0cb3,
    0x4ed8aa4a,
    0x5b9cca4f,
    0x682e6ff3,
    0x748f82ee,
    0x78a5636f,
    0x84c87814.toInt(),
    0x8cc70208.toInt(),
    0x90befffa.toInt(),
    0xa4506ceb.toInt(),
    0xbef9a3f7.toInt(),
    0xc67178f2.toInt(),
  )

fun sha256Bytes(data: ByteArray): ByteArray {
  val bitLen = data.size.toLong() * 8L
  val padZeroCount = ((55 - (data.size % 64)) + 64) % 64
  val totalLen = data.size + 1 + padZeroCount + 8
  val padded = ByteArray(totalLen)
  data.copyInto(padded)
  padded[data.size] = 0x80.toByte()
  for (i in 0 until 8) {
    padded[totalLen - 1 - i] = ((bitLen ushr (i * 8)) and 0xffL).toByte()
  }

  var h0 = 0x6a09e667
  var h1 = 0xbb67ae85.toInt()
  var h2 = 0x3c6ef372
  var h3 = 0xa54ff53a.toInt()
  var h4 = 0x510e527f
  var h5 = 0x9b05688c.toInt()
  var h6 = 0x1f83d9ab
  var h7 = 0x5be0cd19

  val w = IntArray(64)
  var offset = 0
  while (offset < totalLen) {
    for (i in 0 until 16) {
      val b = offset + i * 4
      w[i] =
        ((padded[b].toInt() and 0xff) shl 24) or
        ((padded[b + 1].toInt() and 0xff) shl 16) or
        ((padded[b + 2].toInt() and 0xff) shl 8) or
        (padded[b + 3].toInt() and 0xff)
    }
    for (i in 16 until 64) {
      val s0 = w[i - 15].rotateRight(7) xor w[i - 15].rotateRight(18) xor (w[i - 15] ushr 3)
      val s1 = w[i - 2].rotateRight(17) xor w[i - 2].rotateRight(19) xor (w[i - 2] ushr 10)
      w[i] = w[i - 16] + s0 + w[i - 7] + s1
    }

    var a = h0
    var b = h1
    var c = h2
    var d = h3
    var e = h4
    var f = h5
    var g = h6
    var h = h7

    for (i in 0 until 64) {
      val s1 = e.rotateRight(6) xor e.rotateRight(11) xor e.rotateRight(25)
      val ch = (e and f) xor (e.inv() and g)
      val temp1 = h + s1 + ch + SHA256_K[i] + w[i]
      val s0 = a.rotateRight(2) xor a.rotateRight(13) xor a.rotateRight(22)
      val maj = (a and b) xor (a and c) xor (b and c)
      val temp2 = s0 + maj

      h = g
      g = f
      f = e
      e = d + temp1
      d = c
      c = b
      b = a
      a = temp1 + temp2
    }

    h0 += a
    h1 += b
    h2 += c
    h3 += d
    h4 += e
    h5 += f
    h6 += g
    h7 += h
    offset += 64
  }

  val out = ByteArray(32)
  val words = intArrayOf(h0, h1, h2, h3, h4, h5, h6, h7)
  for (i in 0 until 8) {
    val word = words[i]
    out[i * 4] = ((word ushr 24) and 0xff).toByte()
    out[i * 4 + 1] = ((word ushr 16) and 0xff).toByte()
    out[i * 4 + 2] = ((word ushr 8) and 0xff).toByte()
    out[i * 4 + 3] = (word and 0xff).toByte()
  }
  return out
}

fun hmacSha256Hex(
  secret: String,
  payload: String,
): String {
  val blockSize = 64
  val rawKey = secret.encodeToByteArray()
  val key = if (rawKey.size > blockSize) sha256Bytes(rawKey) else rawKey
  val oKeyPad = ByteArray(blockSize) { i -> ((if (i < key.size) key[i].toInt() else 0) xor 0x5c).toByte() }
  val iKeyPad = ByteArray(blockSize) { i -> ((if (i < key.size) key[i].toInt() else 0) xor 0x36).toByte() }
  val message = payload.encodeToByteArray()
  val inner = sha256Bytes(iKeyPad + message)
  val outer = sha256Bytes(oKeyPad + inner)
  val hexChars = "0123456789abcdef"
  val sb = StringBuilder(outer.size * 2)
  for (byte in outer) {
    val v = byte.toInt() and 0xff
    sb.append(hexChars[v ushr 4])
    sb.append(hexChars[v and 0x0f])
  }
  return sb.toString()
}

private fun constantTimeEquals(
  a: String,
  b: String,
): Boolean {
  if (a.length != b.length) return false
  var diff = 0
  for (i in a.indices) {
    diff = diff or (a[i].code xor b[i].code)
  }
  return diff == 0
}

fun verifyWebhookHmacSignature(
  payload: String,
  secret: String,
  signatureHeader: String,
  timestamp: String? = null,
): Boolean {
  val trimmed = signatureHeader.trim()
  if (trimmed.isEmpty() || secret.isEmpty()) return false

  if (trimmed.contains("v1=")) {
    val pairs =
      trimmed.split(',').associate { part ->
        val kv = part.trim().split('=', limit = 2)
        kv[0].trim() to kv.getOrElse(1) { "" }.trim()
      }
    val ts = pairs["t"] ?: timestamp ?: return false
    val provided = pairs["v1"]?.lowercase() ?: return false
    val expected = hmacSha256Hex(secret, "$ts.$payload")
    return constantTimeEquals(expected, provided)
  }

  val normalized =
    when {
      trimmed.startsWith("sha256=", ignoreCase = true) -> trimmed.substring(7).lowercase()
      else -> trimmed.lowercase()
    }
  val signedMessage = if (timestamp != null) "$timestamp.$payload" else payload
  val expected = hmacSha256Hex(secret, signedMessage)
  return constantTimeEquals(expected, normalized)
}

fun buildWebhookReplayRequest(
  delivery: WebhookDelivery,
  endpoint: WebhookEndpoint,
  signSecret: String? = endpoint.secret,
): WebhookReplayRequest {
  val payload = formatWebhookPayload(delivery.requestBody)
  val nextAttempt = (delivery.attempt ?: 1) + 1
  val headers =
    mutableListOf(
      HttpInspectorHeader("Content-Type", "application/json"),
      HttpInspectorHeader("X-Webhook-Event", delivery.eventType),
      HttpInspectorHeader("X-Webhook-Delivery", delivery.id),
      HttpInspectorHeader("X-Webhook-Attempt", nextAttempt.toString()),
    )
  if (!signSecret.isNullOrEmpty()) {
    headers.add(HttpInspectorHeader("X-Webhook-Signature", "sha256=${hmacSha256Hex(signSecret, payload)}"))
  }
  return WebhookReplayRequest(
    deliveryId = delivery.id,
    endpointUrl = endpoint.url,
    eventType = delivery.eventType,
    payload = payload,
    attempt = nextAttempt,
    headers = headers,
  )
}

fun filterWebhookDeliveries(
  deliveries: List<WebhookDelivery>,
  query: String = "",
  status: WebhookDeliveryStatus? = null,
  eventType: String? = null,
): List<WebhookDelivery> {
  val q = query.trim().lowercase()
  return deliveries.filter { d ->
    if (status != null && d.status != status) return@filter false
    if (eventType != null && !d.eventType.equals(eventType, ignoreCase = true)) return@filter false
    if (q.isNotEmpty()) {
      val matchesEvent = d.eventType.lowercase().contains(q)
      val matchesReq = formatWebhookPayload(d.requestBody).lowercase().contains(q)
      val matchesRes = formatWebhookPayload(d.responseBody).lowercase().contains(q)
      if (!matchesEvent && !matchesReq && !matchesRes) return@filter false
    }
    true
  }
}

@Composable
fun MoleculeWebhookInspector(
  deliveries: List<WebhookDelivery>,
  modifier: Modifier = Modifier,
  onRetry: ((WebhookDelivery) -> Unit)? = null,
  onSelect: ((WebhookDelivery) -> Unit)? = null,
  selectedId: String? = null,
) {
  val gap = LocalTokens.current.gap / 2
  val requestLabel = t("webhookInspector.request", "Request")
  val responseLabel = t("webhookInspector.response", "Response")
  val retryLabel = t("webhookInspector.retry", "Retry")

  Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
    deliveries.forEach { delivery ->
      val isSelected = delivery.id == selectedId
      val retryable = onRetry != null && delivery.status == WebhookDeliveryStatus.Failure
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(gap),
        verticalAlignment = Alignment.Top,
      ) {
        Surface(
          modifier = Modifier.weight(1f),
          color = MaterialTheme.colorScheme.surfaceVariant,
          shape = MaterialTheme.shapes.small,
        ) {
          Column(modifier = Modifier.fillMaxWidth()) {
            Row(
              modifier =
                Modifier
                  .fillMaxWidth()
                  .clickable(role = Role.Button) { onSelect?.invoke(delivery) }
                  .padding(horizontal = gap * 2, vertical = gap),
              horizontalArrangement = Arrangement.spacedBy(gap),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Text(if (isSelected) "▾" else "▸", style = MaterialTheme.typography.labelSmall)
              Text(delivery.timestamp, style = MaterialTheme.typography.labelSmall)
              MoleculeStatusBadge(
                label = delivery.statusCode.toString(),
                kind = webhookStatusTone(delivery.status),
              )
              Text(
                text = delivery.eventType,
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.weight(1f),
              )
              delivery.attempt?.let { attempt ->
                Text("#$attempt", style = MaterialTheme.typography.labelSmall)
              }
              delivery.durationMs?.let { ms ->
                Text("${ms}ms", style = MaterialTheme.typography.labelSmall)
              }
            }
            if (isSelected) {
              Column(
                modifier = Modifier.fillMaxWidth().padding(gap * 2),
                verticalArrangement = Arrangement.spacedBy(gap),
              ) {
                if (delivery.requestBody != null) {
                  Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
                    Text(requestLabel, style = MaterialTheme.typography.labelMedium)
                    Text(
                      text = formatWebhookPayload(delivery.requestBody),
                      style = MaterialTheme.typography.bodySmall.copy(fontFamily = moleculeFont(FontRole.Mono)),
                    )
                  }
                }
                if (delivery.responseBody != null) {
                  Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
                    Text(responseLabel, style = MaterialTheme.typography.labelMedium)
                    Text(
                      text = formatWebhookPayload(delivery.responseBody),
                      style = MaterialTheme.typography.bodySmall.copy(fontFamily = moleculeFont(FontRole.Mono)),
                    )
                  }
                }
              }
            }
          }
        }
        if (retryable) {
          Button(
            onClick = { onRetry(delivery) },
            modifier = Modifier.semantics { contentDescription = "$retryLabel ${delivery.eventType}" },
          ) {
            Text(retryLabel)
          }
        }
      }
    }
  }
}
