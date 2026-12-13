package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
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
import kotlin.time.Instant

const val DEFAULT_AGENT_NAME = "the assistant"
const val DEFAULT_PRODUCT_NAME = "the IDE"

data class AgentIdentity(
  val agentName: String = DEFAULT_AGENT_NAME,
  val productName: String = DEFAULT_PRODUCT_NAME,
)

val DEFAULT_AGENT_IDENTITY = AgentIdentity()

enum class ChatRole(
  val wire: String,
) {
  User("user"),
  Assistant("assistant"),
  System("system"),
  ;

  companion object {
    fun fromWire(value: String?): ChatRole = entries.firstOrNull { it.wire == value } ?: User
  }
}

enum class ChatMode(
  val wire: String,
) {
  Plan("plan"),
  Execute("execute"),
  ;

  companion object {
    fun fromWire(value: String?): ChatMode = if (value == "plan") Plan else Execute
  }
}

enum class ToolCallStatus(
  val wire: String,
) {
  Pending("pending"),
  Running("running"),
  Done("done"),
  Error("error"),
}

data class BackgroundTaskState(
  val id: String,
  val kind: String? = null,
  val command: String,
  val description: String? = null,
  val status: String,
  val outputChars: Int? = null,
  val exitCode: Int? = null,
  val startedAt: Long,
  val finishedAt: Long? = null,
)

data class ContextUsage(
  val inputTokens: Int,
  val contextWindow: Int,
  val requestId: String? = null,
  val at: String? = null,
  val loop: Int? = null,
  val compactAtTokens: Int? = null,
  val backgroundCompactAtTokens: Int? = null,
)

sealed interface MessageBlock {
  data class Text(
    val content: String,
  ) : MessageBlock

  data class ToolCallRef(
    val id: String,
  ) : MessageBlock

  data class Thinking(
    val content: String,
  ) : MessageBlock

  data class Verification(
    val status: String,
    val output: String? = null,
    val workspaces: List<String> = emptyList(),
    val categories: List<String>? = null,
    val renderCheckUnavailable: Boolean = false,
  ) : MessageBlock

  data class ResourceLimit(
    val resource: String,
    val message: String,
  ) : MessageBlock
}

sealed interface CardEvent {
  data class Model(
    val model: String,
    val label: String? = null,
    val mode: ChatMode? = null,
    val by: String? = null,
  ) : CardEvent

  data class Mode(
    val mode: ChatMode,
    val by: String? = null,
  ) : CardEvent

  data class Skills(
    val count: Int,
  ) : CardEvent

  data class Setting(
    val setting: String,
    val value: JsonElement? = null,
    val label: String? = null,
    val mode: ChatMode? = null,
    val by: String? = null,
  ) : CardEvent

  data class Custom(
    val name: String,
    val data: Map<String, JsonElement>? = null,
  ) : CardEvent
}

data class ChatAttachment(
  val mediaType: String,
  val data: String,
  val filename: String,
  val size: Int,
)

data class AttachmentMeta(
  val filename: String,
  val mediaType: String,
  val size: Int,
)

data class MessageAuthor(
  val id: String? = null,
  val name: String? = null,
  val avatar: String? = null,
)

data class ToolCall(
  val id: String,
  val name: String,
  val input: JsonElement? = null,
  val output: JsonElement? = null,
  val status: ToolCallStatus = ToolCallStatus.Pending,
  val streamInputChars: Int? = null,
  val isUndone: Boolean = false,
)

data class AIChatMessage(
  val id: String,
  val role: ChatRole,
  val content: String,
  val timestamp: Long,
  val blocks: List<MessageBlock>? = null,
  val cardEvent: CardEvent? = null,
  val toolCalls: List<ToolCall>? = null,
  val isStreaming: Boolean = false,
  val aborted: Boolean = false,
  val queued: Boolean = false,
  val loopLimitReached: Int? = null,
  val attachments: List<AttachmentMeta>? = null,
  val hidden: Boolean = false,
  val automatic: Boolean = false,
  val author: MessageAuthor? = null,
  val teamOnly: Boolean = false,
  val viaDictation: Boolean = false,
)

data class ChatConfig(
  val endpoint: String,
  val messageId: String? = null,
  val projectId: String? = null,
  val systemPrompt: String? = null,
  val model: String? = null,
  val resume: Boolean = false,
  val lastEventId: String? = null,
  val suppressUserMessage: Boolean = false,
  val automatic: Boolean = false,
  val userInitiated: Boolean = false,
  val viaDictation: Boolean = false,
)

sealed interface ChatStreamEvent {
  data class Text(
    val content: String,
  ) : ChatStreamEvent

  data class Thinking(
    val content: String,
  ) : ChatStreamEvent

  data class ToolUseStart(
    val id: String,
    val name: String,
  ) : ChatStreamEvent

  data class ToolInputDelta(
    val id: String,
    val chars: Int,
  ) : ChatStreamEvent

  data class ToolUse(
    val id: String,
    val name: String,
    val input: JsonElement? = null,
  ) : ChatStreamEvent

  data class ToolResult(
    val id: String,
    val output: JsonElement? = null,
  ) : ChatStreamEvent

  data class FileDiff(
    val path: String,
    val oldContent: String?,
    val newContent: String,
  ) : ChatStreamEvent

  data class Conversation(
    val id: String,
  ) : ChatStreamEvent

  data class MessageStart(
    val id: String,
    val timestamp: Long,
  ) : ChatStreamEvent

  data class Attached(
    val messageId: String? = null,
    val timestamp: Long? = null,
  ) : ChatStreamEvent

  data class Card(
    val id: String,
    val timestamp: Long,
    val card: CardEvent,
  ) : ChatStreamEvent

  data class CompleteMessage(
    val message: AIChatMessage,
  ) : ChatStreamEvent

  data class Mode(
    val mode: ChatMode,
    val timestamp: Long? = null,
  ) : ChatStreamEvent

  data class Status(
    val label: String?,
  ) : ChatStreamEvent

  data class BackgroundTask(
    val task: BackgroundTaskState,
  ) : ChatStreamEvent

  data class QueueRemoved(
    val messageId: String,
  ) : ChatStreamEvent

  data class ContextUsageEvent(
    val usage: ContextUsage,
  ) : ChatStreamEvent

  data class Done(
    val outputTokens: Int? = null,
  ) : ChatStreamEvent

  data class Error(
    val message: String,
    val status: Int? = null,
    val transport: Boolean = false,
    val limitType: String? = null,
    val requiresSignup: Boolean? = null,
    val billingAction: String? = null,
    val upgradeTier: String? = null,
  ) : ChatStreamEvent
}

interface ChatProvider {
  val name: String

  suspend fun sendMessage(
    message: String,
    config: ChatConfig,
    onEvent: (ChatStreamEvent) -> Unit,
    attachments: List<ChatAttachment>? = null,
  )

  fun abort()

  suspend fun sendSideMessage(
    message: String,
    config: ChatConfig,
    onEvent: (ChatStreamEvent) -> Unit,
  ) = sendMessage(message, config, onEvent)

  suspend fun queueMessage(
    message: String,
    config: ChatConfig,
    onEvent: (ChatStreamEvent) -> Unit,
    attachments: List<ChatAttachment>? = null,
    messageId: String? = null,
  ) = Unit

  suspend fun editQueuedMessage(
    messageId: String,
    message: String,
    config: ChatConfig,
    attachments: List<ChatAttachment>? = null,
  ) = Unit

  suspend fun deleteQueuedMessage(
    messageId: String,
    config: ChatConfig,
  ) = Unit

  suspend fun clearHistory(config: ChatConfig)

  suspend fun loadHistory(config: ChatConfig): List<AIChatMessage>
}

val aiChatKey = Key<ChatProvider>("ai-chat")

private val pendingToolStatuses = setOf("awaiting_response", "blocked_by_hook")

fun isResolvedToolOutput(output: JsonElement?): Boolean {
  if (output == null || output is JsonNull) return false
  val obj = output as? JsonObject ?: return true
  val status = obj["status"]?.jsonPrimitive?.contentOrNull
  return status == null || status !in pendingToolStatuses
}

fun deriveToolStatus(output: JsonElement?): ToolCallStatus {
  val obj = output as? JsonObject
  return if (obj != null && "error" in obj) ToolCallStatus.Error else ToolCallStatus.Done
}

fun messageProgress(message: AIChatMessage): Int {
  var score = message.content.length
  message.toolCalls?.forEach { tc ->
    score += 50
    if (isResolvedToolOutput(tc.output)) score += 50
    score += tc.streamInputChars ?: 0
  }
  message.blocks?.forEach { block ->
    score +=
      when (block) {
        is MessageBlock.Text -> block.content.length
        is MessageBlock.Thinking -> block.content.length
        else -> 10
      }
  }
  return score
}

fun localOnlyMessages(
  prev: List<AIChatMessage>,
  history: List<AIChatMessage>,
): List<AIChatMessage> {
  val historyIds = history.map { it.id }.toSet()
  val serverUserContents = history.filter { it.role == ChatRole.User }.map { it.content }.toSet()
  return prev.filter { m ->
    m.id !in historyIds && !(m.role == ChatRole.User && !m.queued && m.content in serverUserContents)
  }
}

fun convergeHistory(
  prev: List<AIChatMessage>,
  history: List<AIChatMessage>,
): List<AIChatMessage> {
  val prevById = prev.associateBy { it.id }
  val merged =
    history.map { h ->
      val local = prevById[h.id] ?: return@map h
      if (local.queued) return@map h
      if (h.queued) return@map local
      val winner = if (messageProgress(local) >= messageProgress(h)) local else h
      if (local.isStreaming && !winner.isStreaming) winner.copy(isStreaming = true) else winner
    }
  val extras = localOnlyMessages(prev, history)
  return if (extras.isNotEmpty()) merged + extras else merged
}

data class ChatErrorMeta(
  val limitType: String? = null,
  val requiresSignup: Boolean? = null,
  val billingAction: String? = null,
  val upgradeTier: String? = null,
)

data class ChatRetryCountdown(
  val secondsRemaining: Int,
  val attempt: Int,
)

data class ChatSessionState(
  val messages: List<AIChatMessage> = emptyList(),
  val isLoading: Boolean = false,
  val isRemoteStreaming: Boolean = false,
  val error: String? = null,
  val errorMeta: ChatErrorMeta? = null,
  val mode: ChatMode = ChatMode.Execute,
  val fastMode: Boolean = false,
  val streamingStatus: String? = null,
  val backgroundTasks: List<BackgroundTaskState> = emptyList(),
  val retryCountdown: ChatRetryCountdown? = null,
)

data class ChatSendOptions(
  val messageId: String? = null,
  val suppressUserMessage: Boolean = false,
  val automatic: Boolean = false,
  val askUserAnswer: Boolean = false,
  val userInitiated: Boolean = false,
  val sideChannel: Boolean = false,
  val viaDictation: Boolean = false,
)

@OptIn(ExperimentalTime::class)
class ChatSession(
  private var provider: ChatProvider,
  private var endpoint: String,
  private var projectId: String? = null,
  private val agentName: String = DEFAULT_AGENT_NAME,
  private val readOnly: Boolean = false,
  private val onFileChange: ((String, String) -> Unit)? = null,
  private val onModeChange: ((ChatMode) -> Unit)? = null,
  private val onConversationId: ((String) -> Unit)? = null,
  private val onStreamEvent: ((ChatStreamEvent) -> Unit)? = null,
  private val nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
  private var state = ChatSessionState()
  private val listeners = LinkedHashSet<() -> Unit>()
  private var activeMessageId: String? = null
  private var seq = 0

  fun getState(): ChatSessionState = state

  fun getServerState(): ChatSessionState = ChatSessionState()

  fun subscribe(listener: () -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  fun setMode(mode: ChatMode) {
    update(state.copy(mode = mode))
    onModeChange?.invoke(mode)
  }

  fun setFastMode(fastMode: Boolean) {
    update(state.copy(fastMode = fastMode))
  }

  fun noteRemoteStreamEvent() {
    if (!state.isLoading) update(state.copy(isRemoteStreaming = true))
  }

  fun cancelRetry() {
    update(state.copy(retryCountdown = null))
  }

  fun appendCardMessage(
    id: String,
    timestamp: Long,
    card: CardEvent,
  ) {
    if (state.messages.any { it.id == id }) return
    val cardMsg = AIChatMessage(id = id, role = ChatRole.System, content = "", timestamp = timestamp, cardEvent = card)
    update(state.copy(messages = state.messages + cardMsg))
  }

  fun appendCompleteMessage(message: AIChatMessage) {
    val existing = state.messages.indexOfFirst { it.id == message.id }
    val next =
      if (existing >= 0) {
        state.messages.toMutableList().apply { set(existing, message) }
      } else {
        state.messages + message
      }
    update(state.copy(messages = next))
  }

  fun applyRemoteEvent(event: ChatStreamEvent) {
    if (event is ChatStreamEvent.Card) {
      appendCardMessage(event.id, event.timestamp, event.card)
      return
    }
    if (event is ChatStreamEvent.CompleteMessage) {
      appendCompleteMessage(event.message)
      return
    }
    if (state.isLoading) return
    if (event !is ChatStreamEvent.Done && event !is ChatStreamEvent.Error) {
      noteRemoteStreamEvent()
    }
    applyEvent(event)
  }

  suspend fun reconcileHistory() {
    val history = provider.loadHistory(ChatConfig(endpoint = endpoint, projectId = projectId))
    val converged = convergeHistory(state.messages, history)
    val remoteStreaming = (provider as? HttpChatProvider)?.isServerStreaming ?: state.isRemoteStreaming
    update(state.copy(messages = converged, isRemoteStreaming = if (state.isLoading) false else remoteStreaming))
  }

  suspend fun sendMessage(
    message: String,
    attachments: List<ChatAttachment>? = null,
    options: ChatSendOptions = ChatSendOptions(),
  ) {
    if (readOnly && !options.sideChannel) return
    val msgId = options.messageId ?: "user-${++seq}"
    val config =
      ChatConfig(
        endpoint = endpoint,
        messageId = msgId,
        projectId = projectId,
        suppressUserMessage = options.suppressUserMessage,
        automatic = options.automatic,
        userInitiated = options.userInitiated,
        viaDictation = options.viaDictation,
      )
    if (options.sideChannel) {
      provider.sendSideMessage(message, config) { ev ->
        onStreamEvent?.invoke(ev)
        applyEvent(ev)
      }
      return
    }
    if (state.isLoading) {
      val queuedMsg =
        AIChatMessage(
          id = msgId,
          role = ChatRole.User,
          content = message,
          timestamp = nowMs(),
          queued = true,
          automatic = options.automatic,
          viaDictation = options.viaDictation,
        )
      update(state.copy(messages = state.messages + queuedMsg))
      provider.queueMessage(message, config, { ev -> applyEvent(ev) }, attachments, msgId)
      return
    }
    var nextMessages = state.messages
    if (options.askUserAnswer) {
      nextMessages = resolvePendingAskUser(nextMessages, message)
    }
    if (!options.suppressUserMessage) {
      nextMessages =
        nextMessages +
        AIChatMessage(
          id = msgId,
          role = ChatRole.User,
          content = message,
          timestamp = nowMs(),
          attachments = attachments?.map { AttachmentMeta(it.filename, it.mediaType, it.size) },
          automatic = options.automatic,
          viaDictation = options.viaDictation,
        )
    }
    activeMessageId = null
    update(state.copy(messages = nextMessages, isLoading = true, error = null, errorMeta = null, retryCountdown = null))
    provider.sendMessage(message, config, { ev ->
      onStreamEvent?.invoke(ev)
      applyEvent(ev)
    }, attachments)
    finalizeActive(aborted = false)
  }

  suspend fun editQueuedMessage(
    msgId: String,
    newContent: String,
  ) {
    provider.editQueuedMessage(msgId, newContent, ChatConfig(endpoint = endpoint, projectId = projectId))
    update(
      state.copy(
        messages = state.messages.map { if (it.id == msgId && it.queued) it.copy(content = newContent) else it },
      ),
    )
  }

  suspend fun deleteQueuedMessage(msgId: String) {
    provider.deleteQueuedMessage(msgId, ChatConfig(endpoint = endpoint, projectId = projectId))
    update(state.copy(messages = state.messages.filterNot { it.id == msgId && it.queued }))
  }

  fun clearQueuedForFile(filePath: String) {
    update(
      state.copy(
        messages = state.messages.filterNot { it.queued && it.automatic && it.content.contains(filePath) },
      ),
    )
  }

  fun abort() {
    provider.abort()
    finalizeActive(aborted = true)
  }

  suspend fun clearHistory() {
    provider.clearHistory(ChatConfig(endpoint = endpoint, projectId = projectId))
    activeMessageId = null
    update(state.copy(messages = emptyList(), error = null, errorMeta = null, backgroundTasks = emptyList()))
  }

  private fun resolvePendingAskUser(
    messages: List<AIChatMessage>,
    answer: String,
  ): List<AIChatMessage> {
    val idx =
      messages.indexOfLast { m ->
        m.toolCalls?.any { it.name == "ask_user" && !isResolvedToolOutput(it.output) } == true
      }
    if (idx < 0) return messages
    val target = messages[idx]
    val calls = target.toolCalls.orEmpty().toMutableList()
    val tcIdx = calls.indexOfLast { it.name == "ask_user" && !isResolvedToolOutput(it.output) }
    if (tcIdx < 0) return messages
    calls[tcIdx] = calls[tcIdx].copy(output = JsonPrimitive(answer), status = ToolCallStatus.Done)
    return messages.toMutableList().apply { set(idx, target.copy(toolCalls = calls)) }
  }

  private fun ensureAssistantMessage(
    id: String? = null,
    timestamp: Long = nowMs(),
  ): String {
    val targetId = id ?: activeMessageId ?: "assistant-${++seq}"
    if (activeMessageId != targetId) {
      finalizeActive(aborted = false, clearLoading = false)
      activeMessageId = targetId
    }
    if (state.messages.none { it.id == targetId }) {
      val msg = AIChatMessage(id = targetId, role = ChatRole.Assistant, content = "", timestamp = timestamp, isStreaming = true)
      update(state.copy(messages = state.messages + msg))
    }
    return targetId
  }

  private fun mutateAssistant(
    id: String,
    transform: (AIChatMessage) -> AIChatMessage,
  ) {
    update(state.copy(messages = state.messages.map { if (it.id == id) transform(it) else it }))
  }

  private fun applyEvent(event: ChatStreamEvent) {
    when (event) {
      is ChatStreamEvent.MessageStart -> ensureAssistantMessage(event.id, event.timestamp)
      is ChatStreamEvent.Attached -> {
        if (event.messageId != null) {
          ensureAssistantMessage(event.messageId, event.timestamp ?: nowMs())
        }
      }
      is ChatStreamEvent.Text -> {
        val id = ensureAssistantMessage()
        mutateAssistant(id) { m ->
          val blocks = (m.blocks.orEmpty()).toMutableList()
          val last = blocks.lastOrNull()
          if (last is MessageBlock.Text) {
            blocks[blocks.lastIndex] = MessageBlock.Text(last.content + event.content)
          } else {
            blocks.add(MessageBlock.Text(event.content))
          }
          m.copy(content = m.content + event.content, blocks = blocks, isStreaming = true)
        }
      }
      is ChatStreamEvent.Thinking -> {
        val id = ensureAssistantMessage()
        mutateAssistant(id) { m ->
          val blocks = (m.blocks.orEmpty()).toMutableList()
          val last = blocks.lastOrNull()
          if (last is MessageBlock.Thinking) {
            blocks[blocks.lastIndex] = MessageBlock.Thinking(last.content + event.content)
          } else {
            blocks.add(MessageBlock.Thinking(event.content))
          }
          m.copy(blocks = blocks, isStreaming = true)
        }
      }
      is ChatStreamEvent.ToolUseStart -> {
        val id = ensureAssistantMessage()
        mutateAssistant(id) { m ->
          val calls = m.toolCalls.orEmpty() + ToolCall(event.id, event.name, status = ToolCallStatus.Running)
          val blocks = m.blocks.orEmpty() + MessageBlock.ToolCallRef(event.id)
          m.copy(toolCalls = calls, blocks = blocks)
        }
      }
      is ChatStreamEvent.ToolInputDelta -> {
        val id = ensureAssistantMessage()
        mutateAssistant(id) { m ->
          val calls =
            m.toolCalls.orEmpty().map {
              if (it.id == event.id) it.copy(streamInputChars = (it.streamInputChars ?: 0) + event.chars) else it
            }
          m.copy(toolCalls = calls)
        }
      }
      is ChatStreamEvent.ToolUse -> {
        val id = ensureAssistantMessage()
        mutateAssistant(id) { m ->
          val existing = m.toolCalls.orEmpty()
          val updated =
            if (existing.any { it.id == event.id }) {
              existing.map { if (it.id == event.id) it.copy(input = event.input, status = ToolCallStatus.Running) else it }
            } else {
              existing + ToolCall(event.id, event.name, input = event.input, status = ToolCallStatus.Running)
            }
          val blocks =
            if (m.blocks.orEmpty().any { it is MessageBlock.ToolCallRef && it.id == event.id }) {
              m.blocks.orEmpty()
            } else {
              m.blocks.orEmpty() + MessageBlock.ToolCallRef(event.id)
            }
          m.copy(toolCalls = updated, blocks = blocks)
        }
      }
      is ChatStreamEvent.ToolResult -> {
        val id = ensureAssistantMessage()
        mutateAssistant(id) { m ->
          val calls =
            m.toolCalls.orEmpty().map {
              if (it.id == event.id) it.copy(output = event.output, status = deriveToolStatus(event.output)) else it
            }
          m.copy(toolCalls = calls)
        }
      }
      is ChatStreamEvent.FileDiff -> onFileChange?.invoke(event.path, event.newContent)
      is ChatStreamEvent.Conversation -> onConversationId?.invoke(event.id)
      is ChatStreamEvent.Card -> appendCardMessage(event.id, event.timestamp, event.card)
      is ChatStreamEvent.CompleteMessage -> appendCompleteMessage(event.message)
      is ChatStreamEvent.Mode -> setMode(event.mode)
      is ChatStreamEvent.Status -> update(state.copy(streamingStatus = event.label))
      is ChatStreamEvent.BackgroundTask -> {
        val list = state.backgroundTasks.toMutableList()
        val existing = list.indexOfFirst { it.id == event.task.id }
        if (existing >= 0) list[existing] = event.task else list.add(event.task)
        update(state.copy(backgroundTasks = list))
      }
      is ChatStreamEvent.QueueRemoved -> {
        update(state.copy(messages = state.messages.filterNot { it.id == event.messageId && it.queued }))
      }
      is ChatStreamEvent.ContextUsageEvent -> Unit
      is ChatStreamEvent.Done -> finalizeActive(aborted = false)
      is ChatStreamEvent.Error -> {
        val meta =
          if (event.limitType != null || event.requiresSignup != null || event.billingAction != null || event.upgradeTier != null) {
            ChatErrorMeta(event.limitType, event.requiresSignup, event.billingAction, event.upgradeTier)
          } else {
            null
          }
        finalizeActive(aborted = false)
        update(state.copy(error = event.message, errorMeta = meta))
      }
    }
  }

  private fun finalizeActive(
    aborted: Boolean,
    clearLoading: Boolean = true,
  ) {
    val id = activeMessageId
    val messages =
      if (id != null) {
        state.messages.map {
          if (it.id == id) it.copy(isStreaming = false, aborted = it.aborted || aborted) else it
        }
      } else {
        state.messages
      }
    if (clearLoading) {
      activeMessageId = null
      update(state.copy(messages = messages, isLoading = false, isRemoteStreaming = false, streamingStatus = null))
    } else {
      update(state.copy(messages = messages))
    }
  }

  private fun update(next: ChatSessionState) {
    state = next
    for (listener in listeners.toList()) {
      listener()
    }
  }

  fun identityLabel(): String = agentName
}

data class ChatHttpRequest(
  val method: String,
  val url: String,
  val headers: Map<String, String> = emptyMap(),
  val body: JsonObject? = null,
)

data class ChatHttpResponse(
  val status: Int,
  val headers: Map<String, String> = emptyMap(),
  val chunks: Flow<String>? = null,
  val bodyText: String = "",
) {
  val ok: Boolean get() = status in 200..299
}

fun interface ChatHttpTransport {
  suspend fun execute(request: ChatHttpRequest): ChatHttpResponse
}

fun parseChatStreamEvent(raw: String): ChatStreamEvent? {
  val obj = runCatching { Json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return null
  return when (obj["type"]?.jsonPrimitive?.contentOrNull) {
    "text" -> ChatStreamEvent.Text(obj["content"]?.jsonPrimitive?.contentOrNull.orEmpty())
    "thinking" -> ChatStreamEvent.Thinking(obj["content"]?.jsonPrimitive?.contentOrNull.orEmpty())
    "tool_use_start" ->
      ChatStreamEvent.ToolUseStart(
        id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        name = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      )
    "tool_input_delta" ->
      ChatStreamEvent.ToolInputDelta(
        id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        chars = obj["chars"]?.jsonPrimitive?.intOrNull ?: 0,
      )
    "tool_use" ->
      ChatStreamEvent.ToolUse(
        id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        name = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        input = obj["input"],
      )
    "tool_result" ->
      ChatStreamEvent.ToolResult(
        id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        output = obj["output"],
      )
    "file_diff" ->
      ChatStreamEvent.FileDiff(
        path = obj["path"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        oldContent = obj["oldContent"]?.jsonPrimitive?.contentOrNull,
        newContent = obj["newContent"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      )
    "conversation" -> ChatStreamEvent.Conversation(obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty())
    "message_start" ->
      ChatStreamEvent.MessageStart(
        id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        timestamp = obj["timestamp"]?.jsonPrimitive?.longOrNull ?: 0L,
      )
    "attached" ->
      ChatStreamEvent.Attached(
        messageId = obj["messageId"]?.jsonPrimitive?.contentOrNull,
        timestamp = obj["timestamp"]?.jsonPrimitive?.longOrNull,
      )
    "mode" ->
      ChatStreamEvent.Mode(
        mode = ChatMode.fromWire(obj["mode"]?.jsonPrimitive?.contentOrNull),
        timestamp = obj["timestamp"]?.jsonPrimitive?.longOrNull,
      )
    "status" -> ChatStreamEvent.Status(obj["label"]?.jsonPrimitive?.contentOrNull)
    "queue_removed" -> ChatStreamEvent.QueueRemoved(obj["messageId"]?.jsonPrimitive?.contentOrNull.orEmpty())
    "message" -> obj["message"]?.jsonObject?.let { ChatStreamEvent.CompleteMessage(parseAIChatMessage(it, 0)) }
    "done" ->
      ChatStreamEvent.Done(
        obj["usage"]
          ?.jsonObject
          ?.get("outputTokens")
          ?.jsonPrimitive
          ?.intOrNull,
      )
    "error" ->
      ChatStreamEvent.Error(
        message = obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        status = obj["status"]?.jsonPrimitive?.intOrNull,
        transport = obj["transport"]?.jsonPrimitive?.booleanOrNull ?: false,
        limitType = obj["limitType"]?.jsonPrimitive?.contentOrNull,
        requiresSignup = obj["requiresSignup"]?.jsonPrimitive?.booleanOrNull,
        billingAction = obj["billingAction"]?.jsonPrimitive?.contentOrNull,
        upgradeTier = obj["upgradeTier"]?.jsonPrimitive?.contentOrNull,
      )
    else -> null
  }
}

@OptIn(ExperimentalTime::class)
fun parseAIChatMessage(
  obj: JsonObject,
  fallbackIndex: Int,
): AIChatMessage {
  val rawTs = obj["timestamp"]
  val timestamp =
    rawTs?.jsonPrimitive?.longOrNull
      ?: rawTs?.jsonPrimitive?.contentOrNull?.let { iso ->
        runCatching { Instant.parse(iso).toEpochMilliseconds() }.getOrNull()
      }
      ?: 0L
  val content = obj["content"]?.jsonPrimitive?.contentOrNull.orEmpty()
  val toolCalls =
    obj["toolCalls"]?.jsonArray?.map { el ->
      val tc = el.jsonObject
      val output = tc["output"]
      ToolCall(
        id = tc["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        name = tc["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        input = tc["input"],
        output = output,
        status = deriveToolStatus(output),
      )
    }
  var blocks =
    obj["blocks"]?.jsonArray?.mapNotNull { el ->
      val b = el.jsonObject
      when (b["type"]?.jsonPrimitive?.contentOrNull) {
        "text" -> MessageBlock.Text(b["content"]?.jsonPrimitive?.contentOrNull.orEmpty())
        "thinking" -> MessageBlock.Thinking(b["content"]?.jsonPrimitive?.contentOrNull.orEmpty())
        "tool_call" -> MessageBlock.ToolCallRef(b["id"]?.jsonPrimitive?.contentOrNull.orEmpty())
        else -> null
      }
    }
  if (blocks == null && (content.isNotEmpty() || !toolCalls.isNullOrEmpty())) {
    blocks =
      buildList {
        if (content.isNotEmpty()) add(MessageBlock.Text(content))
        toolCalls?.forEach { add(MessageBlock.ToolCallRef(it.id)) }
      }
  }
  return AIChatMessage(
    id = obj["id"]?.jsonPrimitive?.contentOrNull ?: "msg-$fallbackIndex",
    role = ChatRole.fromWire(obj["role"]?.jsonPrimitive?.contentOrNull),
    content = content,
    timestamp = timestamp,
    blocks = blocks,
    toolCalls = toolCalls,
    aborted = obj["aborted"]?.jsonPrimitive?.booleanOrNull ?: false,
    queued = obj["queued"]?.jsonPrimitive?.booleanOrNull ?: false,
    hidden = obj["hidden"]?.jsonPrimitive?.booleanOrNull ?: false,
    automatic = obj["automatic"]?.jsonPrimitive?.booleanOrNull ?: false,
    teamOnly = obj["teamOnly"]?.jsonPrimitive?.booleanOrNull ?: false,
    viaDictation = obj["viaDictation"]?.jsonPrimitive?.booleanOrNull ?: false,
  )
}

fun appendChatEndpointSuffix(
  endpoint: String,
  suffix: String,
): String {
  val qIdx = endpoint.indexOf('?')
  return if (qIdx < 0) "$endpoint$suffix" else "${endpoint.substring(0, qIdx)}$suffix${endpoint.substring(qIdx)}"
}

class HttpChatProvider(
  private val transport: ChatHttpTransport,
  private val baseUrl: String = "",
  private val headers: Map<String, String> = emptyMap(),
  private val conflictBaseDelayMs: Long = 500L,
  private val resumeBaseDelayMs: Long = 300L,
  private val maxConflictRetries: Int = 10,
  private val maxResumeRetries: Int = 2,
) : ChatProvider {
  override val name: String = "http"
  var isServerStreaming: Boolean = false
    private set
  var lastMeta: Map<String, JsonElement> = emptyMap()
    private set
  private var lastEventId: String? = null
  private var activeJob: Job? = null
  private var idSeq = 0

  fun getLastEventId(): String? = lastEventId

  override suspend fun sendMessage(
    message: String,
    config: ChatConfig,
    onEvent: (ChatStreamEvent) -> Unit,
    attachments: List<ChatAttachment>?,
  ) {
    activeJob?.cancel()
    val job = Job(currentCoroutineContext()[Job])
    activeJob = job
    val url = "$baseUrl${config.endpoint}"
    val reqHeaders =
      buildMap {
        put("Content-Type", "application/json")
        if (config.resume) {
          put("Accept", "text/event-stream")
          val cursor = config.lastEventId ?: lastEventId
          if (!cursor.isNullOrEmpty()) put("Last-Event-ID", cursor)
        }
        putAll(headers)
      }
    val body =
      buildJsonObject {
        put("message", message)
        config.model?.let { put("model", it) }
        config.messageId?.let { put("messageId", it) }
        if (!attachments.isNullOrEmpty()) {
          put(
            "attachments",
            buildJsonArray {
              attachments.forEach { a ->
                add(
                  buildJsonObject {
                    put("mediaType", a.mediaType)
                    put("data", a.data)
                    put("filename", a.filename)
                    put("size", a.size)
                  },
                )
              }
            },
          )
        }
        if (config.resume) put("resume", true)
        if (config.suppressUserMessage) put("suppressUserMessage", true)
        if (config.automatic) put("automatic", true)
        if (config.userInitiated) put("userInitiated", true)
        if (config.viaDictation) put("viaDictation", true)
      }
    try {
      var response: ChatHttpResponse? = null
      for (attempt in 0..maxConflictRetries) {
        response = executeResumeAware(ChatHttpRequest("POST", url, reqHeaders, body), config.resume, job)
        if (job.isCancelled) return
        if (response.status != 409) break
        val errorKey =
          runCatching {
            Json
              .parseToJsonElement(response.bodyText)
              .jsonObject["errorKey"]
              ?.jsonPrimitive
              ?.contentOrNull
          }.getOrNull()
        if (!errorKey.isNullOrEmpty()) break
        if (attempt < maxConflictRetries) {
          delay(conflictBaseDelayMs shl minOf(attempt, 10))
          if (job.isCancelled) return
        }
      }
      val finalResponse = response ?: return
      if (!finalResponse.ok) {
        val parsed = runCatching { Json.parseToJsonElement(finalResponse.bodyText).jsonObject }.getOrNull()
        val errMsg = parsed?.get("error")?.jsonPrimitive?.contentOrNull ?: "HTTP ${finalResponse.status}: ${finalResponse.bodyText}"
        onEvent(
          ChatStreamEvent.Error(
            message = errMsg,
            status = finalResponse.status,
            limitType = parsed?.get("limitType")?.jsonPrimitive?.contentOrNull,
            requiresSignup = parsed?.get("requiresSignup")?.jsonPrimitive?.booleanOrNull,
            billingAction = parsed?.get("billingAction")?.jsonPrimitive?.contentOrNull,
            upgradeTier = parsed?.get("upgradeTier")?.jsonPrimitive?.contentOrNull,
          ),
        )
        return
      }
      val chunks = finalResponse.chunks
      if (chunks == null) {
        onEvent(ChatStreamEvent.Error("No response body", transport = true))
        return
      }
      pumpSse(chunks, onEvent, job) { id -> lastEventId = id }
    } catch (_: CancellationException) {
      return
    } catch (err: Exception) {
      if (!job.isCancelled) {
        onEvent(ChatStreamEvent.Error(err.message ?: "Stream error", transport = true))
      }
    } finally {
      if (activeJob === job) activeJob = null
      job.complete()
    }
  }

  private suspend fun executeResumeAware(
    request: ChatHttpRequest,
    resumeEnabled: Boolean,
    job: Job,
  ): ChatHttpResponse {
    val retryStatuses = setOf(502, 503, 504)
    for (attempt in 0..maxResumeRetries) {
      val response = transport.execute(request)
      if (!resumeEnabled || response.status !in retryStatuses || attempt >= maxResumeRetries || job.isCancelled) {
        return response
      }
      val retryAfter =
        response.headers.entries
          .firstOrNull { it.key.equals("retry-after", ignoreCase = true) }
          ?.value
          ?.trim()
      val delayMs = retryAfter?.toLongOrNull()?.times(1000L)?.coerceAtMost(5000L) ?: minOf(resumeBaseDelayMs shl attempt, 5000L)
      delay(delayMs)
    }
    return transport.execute(request)
  }

  private suspend fun pumpSse(
    chunks: Flow<String>,
    onEvent: (ChatStreamEvent) -> Unit,
    job: Job?,
    onId: ((String) -> Unit)? = null,
  ) {
    var buffer = ""
    chunks.collect { chunk ->
      if (job?.isCancelled == true) throw CancellationException("Aborted")
      buffer += chunk
      val lines = buffer.split('\n')
      buffer = lines.last()
      for (i in 0 until lines.lastIndex) {
        val line = lines[i].trimEnd('\r')
        if (line.startsWith("id: ")) {
          onId?.invoke(line.substring(4).trim())
        } else if (line.startsWith("data: ")) {
          val data = line.substring(6).trim()
          if (data.isNotEmpty()) parseChatStreamEvent(data)?.let(onEvent)
        }
      }
    }
    val tail = buffer.trimEnd('\r')
    if (tail.startsWith("data: ")) {
      val data = tail.substring(6).trim()
      if (data.isNotEmpty()) parseChatStreamEvent(data)?.let(onEvent)
    }
  }

  override suspend fun sendSideMessage(
    message: String,
    config: ChatConfig,
    onEvent: (ChatStreamEvent) -> Unit,
  ) {
    val url = "$baseUrl${config.endpoint}"
    val body =
      buildJsonObject {
        put("message", message)
        if (config.suppressUserMessage) put("suppressUserMessage", true)
      }
    try {
      val response = transport.execute(ChatHttpRequest("POST", url, mapOf("Content-Type" to "application/json") + headers, body))
      if (!response.ok) {
        val err =
          runCatching {
            Json
              .parseToJsonElement(response.bodyText)
              .jsonObject["error"]
              ?.jsonPrimitive
              ?.contentOrNull
          }.getOrNull() ?: "HTTP ${response.status}: ${response.bodyText}"
        onEvent(ChatStreamEvent.Error(err, status = response.status))
        return
      }
      val chunks = response.chunks
      if (chunks == null) {
        onEvent(ChatStreamEvent.Error("No response body", transport = true))
        return
      }
      pumpSse(chunks, onEvent, null)
    } catch (err: Exception) {
      onEvent(ChatStreamEvent.Error(err.message ?: "Stream error", transport = true))
    }
  }

  override suspend fun queueMessage(
    message: String,
    config: ChatConfig,
    onEvent: (ChatStreamEvent) -> Unit,
    attachments: List<ChatAttachment>?,
    messageId: String?,
  ) {
    val id = messageId ?: config.messageId ?: "queued-${++idSeq}"
    val url = appendChatEndpointSuffix("$baseUrl${config.endpoint}", "-queue")
    val body =
      buildJsonObject {
        put("id", id)
        put("message", message)
        if (config.suppressUserMessage) put("suppressUserMessage", true)
        if (config.automatic) put("automatic", true)
        if (config.userInitiated) put("userInitiated", true)
        if (config.viaDictation) put("viaDictation", true)
      }
    val response = transport.execute(ChatHttpRequest("POST", url, mapOf("Content-Type" to "application/json") + headers, body))
    val parsed = Json.parseToJsonElement(response.bodyText).jsonObject
    if (!response.ok) {
      throw IllegalStateException(parsed["error"]?.jsonPrimitive?.contentOrNull ?: "Failed to send message")
    }
    if (parsed["sendImmediately"]?.jsonPrimitive?.booleanOrNull == true) {
      var failed: String? = null
      sendSideMessage(message, config) { ev ->
        if (ev is ChatStreamEvent.Error) failed = ev.message
        onEvent(ev)
      }
      failed?.let { throw IllegalStateException(it) }
      onEvent(ChatStreamEvent.CompleteMessage(AIChatMessage(id, ChatRole.User, message, 0L, queued = false, hidden = true)))
      return
    }
    val msgObj = parsed["message"]?.jsonObject ?: throw IllegalStateException("Failed to send message")
    val msg = parseAIChatMessage(msgObj, 0)
    if (msg.id != id) throw IllegalStateException("Failed to send message")
    onEvent(ChatStreamEvent.CompleteMessage(msg))
  }

  override suspend fun editQueuedMessage(
    messageId: String,
    message: String,
    config: ChatConfig,
    attachments: List<ChatAttachment>?,
  ) {
    val url = appendChatEndpointSuffix("$baseUrl${config.endpoint}", "-queue")
    val body =
      buildJsonObject {
        put("id", messageId)
        put("message", message)
      }
    val response = transport.execute(ChatHttpRequest("PATCH", url, mapOf("Content-Type" to "application/json") + headers, body))
    if (!response.ok) throw IllegalStateException("Failed to edit queued message")
  }

  override suspend fun deleteQueuedMessage(
    messageId: String,
    config: ChatConfig,
  ) {
    val url = appendChatEndpointSuffix("$baseUrl${config.endpoint}", "-queue")
    val body = buildJsonObject { put("id", messageId) }
    val response = transport.execute(ChatHttpRequest("DELETE", url, mapOf("Content-Type" to "application/json") + headers, body))
    if (!response.ok) throw IllegalStateException("Failed to delete queued message")
  }

  suspend fun abortOnServer(
    config: ChatConfig,
    conversationId: String? = null,
    userInitiated: Boolean = false,
  ) {
    val url = appendChatEndpointSuffix("$baseUrl${config.endpoint}", "-abort")
    val body =
      buildJsonObject {
        conversationId?.let { put("conversationId", it) }
        if (userInitiated) put("userInitiated", true)
      }
    runCatching {
      transport.execute(ChatHttpRequest("POST", url, mapOf("Content-Type" to "application/json") + headers, body))
    }
  }

  override fun abort() {
    activeJob?.cancel()
    activeJob = null
  }

  override suspend fun clearHistory(config: ChatConfig) {
    transport.execute(ChatHttpRequest("DELETE", "$baseUrl${config.endpoint}", headers))
  }

  override suspend fun loadHistory(config: ChatConfig): List<AIChatMessage> {
    val response = transport.execute(ChatHttpRequest("GET", "$baseUrl${config.endpoint}", headers))
    if (!response.ok) throw IllegalStateException("Failed to load chat history: HTTP ${response.status}")
    val obj = Json.parseToJsonElement(response.bodyText).jsonObject
    isServerStreaming = obj["streaming"]?.jsonPrimitive?.booleanOrNull ?: false
    lastMeta = obj.filterKeys { it != "messages" && it != "streaming" }
    return obj["messages"]?.jsonArray?.mapIndexed { idx, el -> parseAIChatMessage(el.jsonObject, idx) }.orEmpty()
  }
}
