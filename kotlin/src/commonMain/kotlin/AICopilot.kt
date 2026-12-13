package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

data class CopilotRange(
  val startLine: Int,
  val startColumn: Int,
  val endLine: Int,
  val endColumn: Int,
)

data class CopilotSuggestion(
  val id: String,
  val text: String,
  val range: CopilotRange? = null,
  val label: String? = null,
  val metadata: Map<String, JsonElement>? = null,
)

data class CopilotContext(
  val prefix: String,
  val suffix: String,
  val language: String? = null,
  val filePath: String? = null,
  val cursorLine: Int? = null,
  val cursorColumn: Int? = null,
)

data class AICopilotConfig(
  val endpoint: String,
  val maxSuggestions: Int? = null,
  val model: String? = null,
  val projectId: String? = null,
)

sealed interface CopilotEvent {
  data class Single(
    val suggestion: CopilotSuggestion,
  ) : CopilotEvent

  data class Batch(
    val suggestions: List<CopilotSuggestion>,
  ) : CopilotEvent

  data object Done : CopilotEvent

  data class Error(
    val message: String,
  ) : CopilotEvent
}

interface AICopilotProvider {
  val name: String

  suspend fun getSuggestions(
    context: CopilotContext,
    config: AICopilotConfig,
    onEvent: (CopilotEvent) -> Unit,
  )

  suspend fun acceptSuggestion(
    suggestion: CopilotSuggestion,
    config: AICopilotConfig,
  )

  suspend fun rejectSuggestion(
    suggestion: CopilotSuggestion,
    config: AICopilotConfig,
  )

  fun abort()
}

val aiCopilotKey = Key<AICopilotProvider>("ai-copilot")

private fun parseCopilotSuggestion(obj: JsonObject): CopilotSuggestion {
  val rangeObj = obj["range"]?.jsonObject
  val range =
    rangeObj?.let { r ->
      CopilotRange(
        startLine = r["startLine"]?.jsonPrimitive?.intOrNull ?: 0,
        startColumn = r["startColumn"]?.jsonPrimitive?.intOrNull ?: 0,
        endLine = r["endLine"]?.jsonPrimitive?.intOrNull ?: 0,
        endColumn = r["endColumn"]?.jsonPrimitive?.intOrNull ?: 0,
      )
    }
  return CopilotSuggestion(
    id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    range = range,
    label = obj["label"]?.jsonPrimitive?.contentOrNull,
    metadata = obj["metadata"]?.jsonObject?.toMap(),
  )
}

fun parseCopilotEvent(raw: String): CopilotEvent? {
  val obj = runCatching { Json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return null
  return when (obj["type"]?.jsonPrimitive?.contentOrNull) {
    "suggestion" -> obj["suggestion"]?.jsonObject?.let { CopilotEvent.Single(parseCopilotSuggestion(it)) }
    "suggestions" ->
      CopilotEvent.Batch(
        obj["suggestions"]?.jsonArray?.map { parseCopilotSuggestion(it.jsonObject) }.orEmpty(),
      )
    "done" -> CopilotEvent.Done
    "error" -> CopilotEvent.Error(obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty())
    else -> null
  }
}

class DefaultCopilotProvider(
  private val adapter: StreamingHttpAdapter,
  private val baseUrl: String = "",
  private val headers: Map<String, String> = emptyMap(),
) : AICopilotProvider {
  override val name: String = "default"
  private var activeJob: Job? = null

  override suspend fun getSuggestions(
    context: CopilotContext,
    config: AICopilotConfig,
    onEvent: (CopilotEvent) -> Unit,
  ) {
    activeJob?.cancel()
    val job = Job(currentCoroutineContext()[Job])
    activeJob = job
    val payload =
      buildJsonObject {
        put("prefix", context.prefix)
        put("suffix", context.suffix)
        context.language?.let { put("language", it) }
        context.filePath?.let { put("filePath", it) }
        context.cursorLine?.let { put("cursorLine", it) }
        context.cursorColumn?.let { put("cursorColumn", it) }
        config.model?.let { put("model", it) }
        config.maxSuggestions?.let { put("maxSuggestions", it) }
        config.projectId?.let { put("projectId", it) }
      }
    val requestHeaders = mapOf("Content-Type" to "application/json") + headers
    try {
      val response = adapter.postStream("$baseUrl${config.endpoint}", requestHeaders, payload)
      if (job.isCancelled) return
      if (!response.ok) {
        val parsedErr =
          runCatching {
            Json
              .parseToJsonElement(response.bodyText)
              .jsonObject["error"]
              ?.jsonPrimitive
              ?.contentOrNull
          }.getOrNull()
        onEvent(CopilotEvent.Error(parsedErr ?: "HTTP ${response.status}: ${response.bodyText}"))
        return
      }
      val chunks = response.chunks
      if (chunks == null) {
        onEvent(CopilotEvent.Error("No response body"))
        return
      }
      collectSseDataLines(chunks) { data ->
        if (job.isCancelled) throw CancellationException("Aborted")
        parseCopilotEvent(data)?.let(onEvent)
      }
    } catch (_: CancellationException) {
      return
    } catch (err: Exception) {
      if (!job.isCancelled) {
        onEvent(CopilotEvent.Error(err.message ?: "Stream error"))
      }
    } finally {
      if (activeJob === job) activeJob = null
      job.complete()
    }
  }

  override suspend fun acceptSuggestion(
    suggestion: CopilotSuggestion,
    config: AICopilotConfig,
  ) {
    val payload =
      buildJsonObject {
        put("suggestionId", suggestion.id)
        put("action", "accept")
        put("text", suggestion.text)
        suggestion.metadata?.let { put("metadata", JsonObject(it)) }
      }
    runCatching {
      adapter.postStream("$baseUrl${config.endpoint}/feedback", mapOf("Content-Type" to "application/json") + headers, payload)
    }
  }

  override suspend fun rejectSuggestion(
    suggestion: CopilotSuggestion,
    config: AICopilotConfig,
  ) {
    val payload =
      buildJsonObject {
        put("suggestionId", suggestion.id)
        put("action", "reject")
        suggestion.metadata?.let { put("metadata", JsonObject(it)) }
      }
    runCatching {
      adapter.postStream("$baseUrl${config.endpoint}/feedback", mapOf("Content-Type" to "application/json") + headers, payload)
    }
  }

  override fun abort() {
    activeJob?.cancel()
    activeJob = null
  }
}
