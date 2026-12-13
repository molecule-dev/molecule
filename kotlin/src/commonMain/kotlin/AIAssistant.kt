package dev.molecule

import io.ktor.client.HttpClient
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.contentType
import io.ktor.utils.io.readUTF8Line
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlin.time.Clock
import kotlin.time.ExperimentalTime

enum class AssistantPanelPosition(
  val wire: String,
) {
  Right("right"),
  Left("left"),
  Bottom("bottom"),
  Floating("floating"),
}

enum class AssistantRole(
  val wire: String,
) {
  User("user"),
  Assistant("assistant"),
  System("system"),
  ;

  companion object {
    fun fromWire(value: String?): AssistantRole = entries.firstOrNull { it.wire == value } ?: User
  }
}

data class AssistantMessage(
  val id: String,
  val role: AssistantRole,
  val content: String,
  val timestamp: Long,
  val isStreaming: Boolean = false,
  val aborted: Boolean = false,
)

data class AssistantContext(
  val type: String,
  val label: String,
  val value: String,
  val metadata: Map<String, JsonElement>? = null,
)

data class AssistantSuggestion(
  val id: String,
  val label: String,
  val action: String,
  val description: String? = null,
  val icon: String? = null,
)

data class AssistantTokenUsage(
  val inputTokens: Int,
  val outputTokens: Int,
)

sealed interface AssistantStreamEvent {
  data class Text(
    val content: String,
  ) : AssistantStreamEvent

  data class Thinking(
    val content: String,
  ) : AssistantStreamEvent

  data class Suggestions(
    val suggestions: List<AssistantSuggestion>,
  ) : AssistantStreamEvent

  data class Done(
    val usage: AssistantTokenUsage? = null,
  ) : AssistantStreamEvent

  data class Error(
    val message: String,
  ) : AssistantStreamEvent
}

data class AssistantPanelState(
  val isOpen: Boolean = false,
  val position: AssistantPanelPosition = AssistantPanelPosition.Right,
  val messages: List<AssistantMessage> = emptyList(),
  val isLoading: Boolean = false,
  val error: String? = null,
  val suggestions: List<AssistantSuggestion> = emptyList(),
  val context: List<AssistantContext> = emptyList(),
)

data class AIAssistantConfig(
  val endpoint: String,
  val position: AssistantPanelPosition? = null,
  val systemContext: String? = null,
  val suggestions: List<AssistantSuggestion>? = null,
  val maxMessages: Int? = null,
  val persistSession: Boolean = true,
  val sessionKey: String = "mol-assistant",
  val headers: Map<String, String> = emptyMap(),
)

interface AIAssistantProvider {
  val name: String

  fun open(config: AIAssistantConfig)

  fun close()

  fun toggle(config: AIAssistantConfig)

  suspend fun sendMessage(
    message: String,
    config: AIAssistantConfig,
    onEvent: (AssistantStreamEvent) -> Unit,
  )

  fun abort()

  fun setContext(context: List<AssistantContext>)

  fun clearContext()

  suspend fun clearHistory(config: AIAssistantConfig)

  suspend fun loadHistory(config: AIAssistantConfig): List<AssistantMessage>

  fun getState(): AssistantPanelState

  fun subscribe(listener: (AssistantPanelState) -> Unit): () -> Unit
}

val aiAssistantKey = Key<AIAssistantProvider>("ai-assistant")

data class StreamHttpResponse(
  val status: Int,
  val contentType: String = "text/event-stream",
  val chunks: Flow<String>? = null,
  val bodyText: String = "",
) {
  val ok: Boolean get() = status in 200..299
}

interface StreamingHttpAdapter {
  suspend fun postStream(
    url: String,
    headers: Map<String, String>,
    body: JsonObject,
  ): StreamHttpResponse

  suspend fun getText(
    url: String,
    headers: Map<String, String>,
  ): StreamHttpResponse

  suspend fun delete(
    url: String,
    headers: Map<String, String>,
  ): StreamHttpResponse
}

class KtorStreamingHttpAdapter(
  private val client: HttpClient,
) : StreamingHttpAdapter {
  override suspend fun postStream(
    url: String,
    headers: Map<String, String>,
    body: JsonObject,
  ): StreamHttpResponse {
    val response =
      client.post(url) {
        contentType(ContentType.Application.Json)
        headers.forEach { (k, v) -> header(k, v) }
        setBody(body.toString())
      }
    val ct = response.headers["Content-Type"].orEmpty()
    if (response.status.value !in 200..299 || !ct.contains("text/event-stream", ignoreCase = true)) {
      return StreamHttpResponse(response.status.value, ct, null, response.bodyAsText())
    }
    val channel = response.bodyAsChannel()
    val chunks =
      flow {
        while (!channel.isClosedForRead) {
          val line = channel.readUTF8Line() ?: break
          emit("$line\n")
        }
      }
    return StreamHttpResponse(response.status.value, ct, chunks)
  }

  override suspend fun getText(
    url: String,
    headers: Map<String, String>,
  ): StreamHttpResponse {
    val response =
      client.get(url) {
        headers.forEach { (k, v) -> header(k, v) }
      }
    return StreamHttpResponse(
      status = response.status.value,
      contentType = response.headers["Content-Type"].orEmpty(),
      bodyText = response.bodyAsText(),
    )
  }

  override suspend fun delete(
    url: String,
    headers: Map<String, String>,
  ): StreamHttpResponse {
    val response =
      client.delete(url) {
        headers.forEach { (k, v) -> header(k, v) }
      }
    return StreamHttpResponse(
      status = response.status.value,
      contentType = response.headers["Content-Type"].orEmpty(),
      bodyText = response.bodyAsText(),
    )
  }
}

internal suspend fun collectSseDataLines(
  chunks: Flow<String>,
  onData: (String) -> Unit,
) {
  var buffer = ""
  chunks.collect { chunk ->
    buffer += chunk
    val parts = buffer.split('\n')
    buffer = parts.last()
    for (i in 0 until parts.lastIndex) {
      val line = parts[i].trimEnd('\r')
      if (line.startsWith("data: ")) {
        val data = line.substring(6).trim()
        if (data.isNotEmpty()) onData(data)
      }
    }
  }
  val tail = buffer.trimEnd('\r')
  if (tail.startsWith("data: ")) {
    val data = tail.substring(6).trim()
    if (data.isNotEmpty()) onData(data)
  }
}

private fun parseSuggestion(obj: JsonObject): AssistantSuggestion =
  AssistantSuggestion(
    id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    label = obj["label"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    action = obj["action"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    description = obj["description"]?.jsonPrimitive?.contentOrNull,
    icon = obj["icon"]?.jsonPrimitive?.contentOrNull,
  )

fun parseAssistantStreamEvent(raw: String): AssistantStreamEvent? {
  val obj =
    runCatching { Json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return null
  return when (obj["type"]?.jsonPrimitive?.contentOrNull) {
    "text" -> AssistantStreamEvent.Text(obj["content"]?.jsonPrimitive?.contentOrNull.orEmpty())
    "thinking" -> AssistantStreamEvent.Thinking(obj["content"]?.jsonPrimitive?.contentOrNull.orEmpty())
    "suggestion" -> {
      val list = obj["suggestions"]?.jsonArray?.map { parseSuggestion(it.jsonObject) }.orEmpty()
      AssistantStreamEvent.Suggestions(list)
    }
    "done" -> {
      val usage =
        obj["usage"]?.jsonObject?.let { u ->
          AssistantTokenUsage(
            inputTokens = u["inputTokens"]?.jsonPrimitive?.intOrNull ?: 0,
            outputTokens = u["outputTokens"]?.jsonPrimitive?.intOrNull ?: 0,
          )
        }
      AssistantStreamEvent.Done(usage)
    }
    "error" -> AssistantStreamEvent.Error(obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty())
    else -> null
  }
}

@OptIn(ExperimentalTime::class)
class DefaultAssistantProvider(
  private val adapter: StreamingHttpAdapter,
  private val baseUrl: String = "",
  private val defaultHeaders: Map<String, String> = emptyMap(),
  private val nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) : AIAssistantProvider {
  override val name: String = "default"
  private var state = AssistantPanelState()
  private val listeners = LinkedHashSet<(AssistantPanelState) -> Unit>()
  private var activeJob: Job? = null
  private var messageCounter = 0

  override fun open(config: AIAssistantConfig) {
    updateState(
      state.copy(
        isOpen = true,
        position = config.position ?: state.position,
        suggestions = config.suggestions ?: state.suggestions,
      ),
    )
  }

  override fun close() {
    abort()
    updateState(state.copy(isOpen = false))
  }

  override fun toggle(config: AIAssistantConfig) {
    if (state.isOpen) close() else open(config)
  }

  override suspend fun sendMessage(
    message: String,
    config: AIAssistantConfig,
    onEvent: (AssistantStreamEvent) -> Unit,
  ) {
    abort()
    val userMessage =
      AssistantMessage(
        id = "msg-${messageCounter++}",
        role = AssistantRole.User,
        content = message,
        timestamp = nowMs(),
      )
    val assistantMessage =
      AssistantMessage(
        id = "msg-${messageCounter++}",
        role = AssistantRole.Assistant,
        content = "",
        timestamp = nowMs(),
        isStreaming = true,
      )
    val nextMessages = trimMessages(state.messages + userMessage + assistantMessage, config.maxMessages)
    updateState(state.copy(messages = nextMessages, isLoading = true, error = null))

    val job = Job(currentCoroutineContext()[Job])
    activeJob = job
    val headers =
      buildMap {
        put("Content-Type", "application/json")
        putAll(defaultHeaders)
        putAll(config.headers)
      }
    val payload =
      buildJsonObject {
        put("message", message)
        if (!config.systemContext.isNullOrEmpty()) put("systemContext", config.systemContext)
        if (state.context.isNotEmpty()) {
          put(
            "context",
            buildJsonArray {
              state.context.forEach { item ->
                add(
                  buildJsonObject {
                    put("type", item.type)
                    put("label", item.label)
                    put("value", item.value)
                    item.metadata?.let { meta ->
                      put("metadata", JsonObject(meta))
                    }
                  },
                )
              }
            },
          )
        }
      }
    try {
      val response = adapter.postStream("$baseUrl${config.endpoint}", headers, payload)
      if (job.isCancelled) {
        markAborted(assistantMessage.id, job)
        return
      }
      if (!response.ok) {
        val errorEvent = AssistantStreamEvent.Error("HTTP ${response.status}: ${response.bodyText}")
        onEvent(errorEvent)
        finalizeStream(assistantMessage.id, errorEvent.message, job)
        return
      }
      val chunks = response.chunks
      if (chunks == null) {
        val errorEvent = AssistantStreamEvent.Error("No response body")
        onEvent(errorEvent)
        finalizeStream(assistantMessage.id, errorEvent.message, job)
        return
      }
      collectSseDataLines(chunks) { data ->
        if (job.isCancelled) throw CancellationException("Aborted")
        val event = parseAssistantStreamEvent(data) ?: return@collectSseDataLines
        onEvent(event)
        applyEvent(event, assistantMessage.id, job)
      }
      if (state.messages.any { it.id == assistantMessage.id && it.isStreaming }) {
        finalizeStream(assistantMessage.id, null, job)
      }
    } catch (_: CancellationException) {
      markAborted(assistantMessage.id, job)
    } catch (err: Exception) {
      if (job.isCancelled) {
        markAborted(assistantMessage.id, job)
        return
      }
      val msg = err.message ?: "Unknown error"
      onEvent(AssistantStreamEvent.Error(msg))
      finalizeStream(assistantMessage.id, msg, job)
    } finally {
      if (activeJob === job) activeJob = null
      job.complete()
    }
  }

  override fun abort() {
    activeJob?.cancel()
    activeJob = null
  }

  override fun setContext(context: List<AssistantContext>) {
    updateState(state.copy(context = context.toList()))
  }

  override fun clearContext() {
    updateState(state.copy(context = emptyList()))
  }

  override suspend fun clearHistory(config: AIAssistantConfig) {
    val headers = defaultHeaders + config.headers
    runCatching { adapter.delete("$baseUrl${config.endpoint}", headers) }
    messageCounter = 0
    updateState(
      state.copy(
        messages = emptyList(),
        error = null,
        suggestions = config.suggestions ?: emptyList(),
      ),
    )
  }

  override suspend fun loadHistory(config: AIAssistantConfig): List<AssistantMessage> {
    val headers = defaultHeaders + config.headers
    val response =
      runCatching { adapter.getText("$baseUrl${config.endpoint}", headers) }.getOrNull() ?: return emptyList()
    if (!response.ok) return emptyList()
    val parsed =
      runCatching { Json.parseToJsonElement(response.bodyText).jsonObject }.getOrNull() ?: return emptyList()
    val raw: JsonArray = parsed["messages"]?.jsonArray ?: return emptyList()
    val loaded =
      raw.mapIndexed { index, el ->
        val m = el.jsonObject
        AssistantMessage(
          id = m["id"]?.jsonPrimitive?.contentOrNull ?: "msg-$index",
          role = AssistantRole.fromWire(m["role"]?.jsonPrimitive?.contentOrNull),
          content = m["content"]?.jsonPrimitive?.contentOrNull.orEmpty(),
          timestamp = m["timestamp"]?.jsonPrimitive?.longOrNull ?: nowMs(),
        )
      }
    messageCounter = loaded.size
    updateState(state.copy(messages = loaded))
    return loaded
  }

  override fun getState(): AssistantPanelState = state

  override fun subscribe(listener: (AssistantPanelState) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  private fun applyEvent(
    event: AssistantStreamEvent,
    assistantId: String,
    job: Job,
  ) {
    when (event) {
      is AssistantStreamEvent.Text -> {
        val updated =
          state.messages.map {
            if (it.id == assistantId) it.copy(content = it.content + event.content) else it
          }
        updateState(state.copy(messages = updated))
      }
      is AssistantStreamEvent.Suggestions -> updateState(state.copy(suggestions = event.suggestions))
      is AssistantStreamEvent.Done -> finalizeStream(assistantId, null, job)
      is AssistantStreamEvent.Error -> finalizeStream(assistantId, event.message, job)
      is AssistantStreamEvent.Thinking -> Unit
    }
  }

  private fun finalizeStream(
    assistantId: String,
    error: String?,
    job: Job,
  ) {
    val updated =
      state.messages.map {
        if (it.id == assistantId) it.copy(isStreaming = false) else it
      }
    if (activeJob === job) activeJob = null
    updateState(state.copy(messages = updated, isLoading = false, error = error))
  }

  private fun markAborted(
    assistantId: String,
    job: Job,
  ) {
    val updated =
      state.messages.map {
        if (it.id == assistantId) it.copy(isStreaming = false, aborted = true) else it
      }
    if (activeJob != null && activeJob !== job) {
      updateState(state.copy(messages = updated))
      return
    }
    activeJob = null
    updateState(state.copy(messages = updated, isLoading = false))
  }

  private fun trimMessages(
    messages: List<AssistantMessage>,
    maxMessages: Int?,
  ): List<AssistantMessage> {
    if (maxMessages == null || maxMessages <= 0 || messages.size <= maxMessages) return messages
    return messages.takeLast(maxMessages)
  }

  private fun updateState(next: AssistantPanelState) {
    state = next
    for (listener in listeners.toList()) {
      listener(next)
    }
  }
}

fun assistantMessageJsonPrimitive(value: String): JsonPrimitive = JsonPrimitive(value)
