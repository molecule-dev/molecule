@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlin.time.Clock
import androidx.compose.ui.input.key.Key as ComposeKey

// ---------------------------------------------------------------------------
// 11. Chatbot Tester Feature (chatbot-tester-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

enum class ChatbotMessageRole {
  User,
  Assistant,
  System,
}

data class ChatbotTesterMessage(
  val id: String,
  val role: ChatbotMessageRole,
  val content: String,
  val timestamp: String? = null,
  val latencyMs: Long? = null,
  val promptTokens: Int? = null,
  val completionTokens: Int? = null,
)

data class ChatbotOption(
  val id: String,
  val name: String? = null,
)

enum class ChatbotAssertionKind {
  Contains,
  NotContains,
  MaxLatencyMs,
  RegexMatch,
}

data class ChatbotAssertion(
  val id: String,
  val label: String,
  val kind: ChatbotAssertionKind,
  val expected: String,
)

data class ChatbotScenario(
  val id: String,
  val name: String,
  val prompt: String,
  val systemPrompt: String? = null,
  val assertions: List<ChatbotAssertion> = emptyList(),
)

data class ChatbotAssertionOutcome(
  val assertion: ChatbotAssertion,
  val passed: Boolean,
  val detail: String,
)

data class ChatbotScenarioResult(
  val scenarioId: String,
  val response: String,
  val latencyMs: Long,
  val promptTokens: Int,
  val completionTokens: Int,
  val outcomes: List<ChatbotAssertionOutcome>,
) {
  val passed: Boolean get() = outcomes.all { it.passed }
  val totalTokens: Int get() = promptTokens + completionTokens
}

fun evaluateChatbotAssertion(
  assertion: ChatbotAssertion,
  response: String,
  latencyMs: Long,
): ChatbotAssertionOutcome =
  when (assertion.kind) {
    ChatbotAssertionKind.Contains -> {
      val ok = response.contains(assertion.expected, ignoreCase = true)
      ChatbotAssertionOutcome(
        assertion = assertion,
        passed = ok,
        detail = if (ok) "Contains \"${assertion.expected}\"" else "Missing \"${assertion.expected}\"",
      )
    }
    ChatbotAssertionKind.NotContains -> {
      val ok = !response.contains(assertion.expected, ignoreCase = true)
      ChatbotAssertionOutcome(
        assertion = assertion,
        passed = ok,
        detail = if (ok) "Excluded \"${assertion.expected}\"" else "Unexpectedly matched \"${assertion.expected}\"",
      )
    }
    ChatbotAssertionKind.MaxLatencyMs -> {
      val limit = assertion.expected.toLongOrNull() ?: 0L
      val ok = latencyMs <= limit
      ChatbotAssertionOutcome(
        assertion = assertion,
        passed = ok,
        detail = "${latencyMs}ms / ${limit}ms",
      )
    }
    ChatbotAssertionKind.RegexMatch -> {
      val ok =
        try {
          Regex(assertion.expected).containsMatchIn(response)
        } catch (_: Exception) {
          false
        }
      ChatbotAssertionOutcome(
        assertion = assertion,
        passed = ok,
        detail = if (ok) "Matched /${assertion.expected}/" else "Did not match /${assertion.expected}/",
      )
    }
  }

fun evaluateChatbotScenario(
  scenario: ChatbotScenario,
  response: String,
  latencyMs: Long,
  promptTokens: Int = 0,
  completionTokens: Int = 0,
): ChatbotScenarioResult =
  ChatbotScenarioResult(
    scenarioId = scenario.id,
    response = response,
    latencyMs = latencyMs,
    promptTokens = promptTokens,
    completionTokens = completionTokens,
    outcomes = scenario.assertions.map { evaluateChatbotAssertion(it, response, latencyMs) },
  )

@Composable
fun MoleculeChatbotTester(
  messages: List<ChatbotTesterMessage>,
  onSend: (prompt: String, systemPrompt: String) -> Unit,
  loading: Boolean = false,
  systemPrompt: String = "",
  onSystemPromptChange: ((String) -> Unit)? = null,
  bots: List<ChatbotOption> = emptyList(),
  selectedBotId: String? = null,
  onBotChange: ((String) -> Unit)? = null,
  scenarios: List<ChatbotScenario> = emptyList(),
  onRunScenario: ((ChatbotScenario) -> Unit)? = null,
  scenarioResults: Map<String, ChatbotScenarioResult> = emptyMap(),
  onResetTranscript: (() -> Unit)? = null,
  error: String? = null,
  emptyState: ContentSlot? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  var promptDraft by remember { mutableStateOf("") }
  var localSystemPrompt by remember(systemPrompt) { mutableStateOf(systemPrompt) }
  val activeSystemPrompt = if (onSystemPromptChange != null) systemPrompt else localSystemPrompt

  val totalTokens =
    remember(messages) {
      messages.sumOf { (it.promptTokens ?: 0) + (it.completionTokens ?: 0) }
    }
  val avgLatencyMs =
    remember(messages) {
      val latencies = messages.mapNotNull { it.latencyMs }
      if (latencies.isEmpty()) null else latencies.sum() / latencies.size
    }

  fun submitPrompt() {
    val trimmed = promptDraft.trim()
    if (loading || trimmed.isEmpty()) return
    promptDraft = ""
    onSend(trimmed, activeSystemPrompt)
  }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(
        t("chatbotTester.title", "Chatbot tester"),
        Modifier.semantics { heading() },
        style = MaterialTheme.typography.titleLarge,
      )
      Row(horizontalArrangement = Arrangement.spacedBy(gap / 2), verticalAlignment = Alignment.CenterVertically) {
        if (bots.size > 1 && onBotChange != null) {
          val activeBot = bots.firstOrNull { it.id == selectedBotId } ?: bots.first()
          MoleculeSelect(
            label = activeBot.name?.takeIf { it.isNotBlank() } ?: activeBot.id,
            options = bots.map { it.name?.takeIf { n -> n.isNotBlank() } ?: it.id },
          ) { idx ->
            onBotChange(bots[idx].id)
          }
        }
        if (onResetTranscript != null) {
          OutlinedButton(onClick = onResetTranscript, enabled = !loading && messages.isNotEmpty()) {
            Text(t("chatbotTester.reset", "Reset transcript"))
          }
        }
      }
    }

    if (totalTokens > 0 || avgLatencyMs != null) {
      Row(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
        avgLatencyMs?.let {
          MoleculeStatusBadge(t("chatbotTester.avgLatency", "Avg latency: {{ms}}ms", mapOf("ms" to it.toString())), Tone.Info)
        }
        if (totalTokens > 0) {
          MoleculeStatusBadge(t("chatbotTester.totalTokens", "Tokens: {{count}}", mapOf("count" to totalTokens.toString())), Tone.Neutral)
        }
      }
    }

    OutlinedTextField(
      value = activeSystemPrompt,
      onValueChange = { next ->
        if (onSystemPromptChange != null) {
          onSystemPromptChange(next)
        } else {
          localSystemPrompt = next
        }
      },
      modifier = Modifier.fillMaxWidth(),
      label = { Text(t("chatbotTester.systemPrompt", "System prompt")) },
      placeholder = { Text(t("chatbotTester.systemPromptPlaceholder", "Define assistant behavior…")) },
    )

    if (scenarios.isNotEmpty()) {
      MoleculeCard {
        Text(
          t("chatbotTester.scenarios", "Scenarios"),
          Modifier.semantics { heading() },
          style = MaterialTheme.typography.titleSmall,
        )
        for (scenario in scenarios) {
          val result = scenarioResults[scenario.id]
          Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Column(Modifier.weight(1f)) {
              Text(scenario.name, style = MaterialTheme.typography.titleSmall)
              Text(scenario.prompt, style = MaterialTheme.typography.bodySmall)
              if (result != null) {
                Row(horizontalArrangement = Arrangement.spacedBy(gap / 4), verticalAlignment = Alignment.CenterVertically) {
                  MoleculeStatusBadge(
                    label = if (result.passed) t("chatbotTester.passed", "PASS") else t("chatbotTester.failed", "FAIL"),
                    kind = if (result.passed) Tone.Success else Tone.Error,
                  )
                  Text("${result.latencyMs}ms · ${result.totalTokens} tok", style = MaterialTheme.typography.labelSmall)
                }
                for (outcome in result.outcomes) {
                  Text(
                    "${if (outcome.passed) "✓" else "✕"} ${outcome.assertion.label}: ${outcome.detail}",
                    style = MaterialTheme.typography.bodySmall,
                  )
                }
              }
            }
            if (onRunScenario != null) {
              TextButton(onClick = { onRunScenario(scenario) }, enabled = !loading) {
                Text(t("chatbotTester.runScenario", "Run"))
              }
            }
          }
          HorizontalDivider()
        }
      }
    }

    if (!error.isNullOrBlank()) {
      Surface(
        Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Assertive },
        color = MaterialTheme.colorScheme.errorContainer,
        shape = RoundedCornerShape(8.dp),
      ) {
        Text(error, Modifier.padding(gap / 2), color = MaterialTheme.colorScheme.onErrorContainer)
      }
    }

    MoleculeCard {
      if (messages.isEmpty() && !loading) {
        if (emptyState != null) {
          emptyState()
        } else {
          Text(t("chatbotTester.empty", "Send a prompt to start testing."))
        }
      } else {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
          for (msg in messages) {
            val isUser = msg.role == ChatbotMessageRole.User
            Row(
              Modifier.fillMaxWidth(),
              horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
            ) {
              Surface(
                shape = RoundedCornerShape(12.dp),
                color =
                  if (isUser) {
                    MaterialTheme.colorScheme.primaryContainer
                  } else {
                    MaterialTheme.colorScheme.surfaceVariant
                  },
              ) {
                Column(Modifier.padding(gap / 2), verticalArrangement = Arrangement.spacedBy(gap / 4)) {
                  Text(msg.role.name, style = MaterialTheme.typography.labelSmall)
                  Text(msg.content, style = MaterialTheme.typography.bodyMedium)
                  val metrics =
                    listOfNotNull(
                      msg.latencyMs?.let { "${it}ms" },
                      if (msg.promptTokens != null || msg.completionTokens != null) {
                        "${(msg.promptTokens ?: 0) + (msg.completionTokens ?: 0)} tok"
                      } else {
                        null
                      },
                      msg.timestamp,
                    )
                  if (metrics.isNotEmpty()) {
                    Text(metrics.joinToString(" · "), style = MaterialTheme.typography.labelSmall)
                  }
                }
              }
            }
          }
          if (loading) {
            Text("...", style = MaterialTheme.typography.bodyMedium)
          }
        }
      }
    }

    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      val inputHint = t("chatbotTester.inputPlaceholder", "Type a test prompt…")
      OutlinedTextField(
        value = promptDraft,
        onValueChange = { promptDraft = it },
        modifier =
          Modifier
            .weight(1f)
            .semantics { contentDescription = inputHint }
            .onPreviewKeyEvent { event ->
              if (event.type == KeyEventType.KeyDown && event.key == ComposeKey.Enter && !event.isShiftPressed) {
                submitPrompt()
                true
              } else {
                false
              }
            },
        placeholder = { Text(inputHint) },
      )
      Button(
        onClick = { submitPrompt() },
        enabled = !loading && promptDraft.isNotBlank(),
      ) {
        Text(t("chatbotTester.send", "Send"))
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 12. Embeddable Chat Widget Feature (embeddable-chat-widget & frameworks)
// ---------------------------------------------------------------------------

enum class EmbeddableChatWidgetPosition(
  val serialized: String,
) {
  BottomRight("bottom-right"),
  BottomLeft("bottom-left"),
}

data class EmbeddableChatWidgetTheme(
  val primaryHex: String = "#2563eb",
  val primaryForegroundHex: String = "#ffffff",
)

data class EmbeddableChatWidgetConfig(
  val apiBaseUrl: String,
  val brandName: String,
  val brandLogo: String? = null,
  val position: EmbeddableChatWidgetPosition = EmbeddableChatWidgetPosition.BottomRight,
  val theme: EmbeddableChatWidgetTheme = EmbeddableChatWidgetTheme(),
  val greeting: String? = null,
)

data class EmbeddableChatMessage(
  val id: String,
  val role: ChatbotMessageRole,
  val body: String,
  val timestampMs: Long,
)

sealed interface EmbeddableChatStreamEvent {
  data class Content(
    val delta: String,
  ) : EmbeddableChatStreamEvent

  data object Done : EmbeddableChatStreamEvent

  data class Error(
    val message: String,
  ) : EmbeddableChatStreamEvent
}

private fun parseSseDataPayload(data: String): EmbeddableChatStreamEvent? {
  if (data.isEmpty()) return null
  if (data == "[DONE]") return EmbeddableChatStreamEvent.Done
  return try {
    val parsed = Json.parseToJsonElement(data) as? JsonObject
    if (parsed == null) {
      EmbeddableChatStreamEvent.Content(data)
    } else {
      when (parsed["type"]?.jsonPrimitive?.contentOrNull) {
        "content" -> parsed["delta"]?.jsonPrimitive?.contentOrNull?.let { EmbeddableChatStreamEvent.Content(it) }
        "done" -> EmbeddableChatStreamEvent.Done
        "error" -> EmbeddableChatStreamEvent.Error(parsed["message"]?.jsonPrimitive?.contentOrNull.orEmpty())
        else -> {
          val fallback =
            parsed["content"]?.jsonPrimitive?.contentOrNull
              ?: parsed["text"]?.jsonPrimitive?.contentOrNull
          if (fallback != null) EmbeddableChatStreamEvent.Content(fallback) else null
        }
      }
    }
  } catch (_: Exception) {
    EmbeddableChatStreamEvent.Content(data)
  }
}

fun parseEmbeddableChatSseChunk(raw: String): List<EmbeddableChatStreamEvent> =
  buildList {
    val normalized = raw.replace("\r\n", "\n")
    val lines = normalized.split('\n')
    lines.forEachIndexed { index, line ->
      val trimmed = line.trim()
      if (trimmed.isEmpty()) return@forEachIndexed
      if (trimmed.startsWith("data:")) {
        val payload = trimmed.removePrefix("data:").trim()
        parseSseDataPayload(payload)?.let { add(it) }
      } else {
        val suffix = if (index < lines.lastIndex) "\n" else ""
        add(EmbeddableChatStreamEvent.Content(line + suffix))
      }
    }
  }

private fun escapeHtmlAttr(value: String): String =
  buildString {
    for (ch in value) {
      when (ch) {
        '&' -> append("&amp;")
        '"' -> append("&quot;")
        '<' -> append("&lt;")
        '>' -> append("&gt;")
        else -> append(ch)
      }
    }
  }

fun generateEmbeddableChatSnippet(
  config: EmbeddableChatWidgetConfig,
  scriptUrl: String = "${config.apiBaseUrl.trimEnd('/')}/widget.js",
): String {
  val attrs =
    buildList {
      add("""src="${escapeHtmlAttr(scriptUrl)}"""")
      add("""data-api-base-url="${escapeHtmlAttr(config.apiBaseUrl)}"""")
      add("""data-brand-name="${escapeHtmlAttr(config.brandName)}"""")
      config.brandLogo?.takeIf { it.isNotBlank() }?.let {
        add("""data-brand-logo="${escapeHtmlAttr(it)}"""")
      }
      add("""data-position="${config.position.serialized}"""")
      add("""data-primary-color="${escapeHtmlAttr(config.theme.primaryHex)}"""")
      add("""data-primary-foreground="${escapeHtmlAttr(config.theme.primaryForegroundHex)}"""")
      add("async")
    }
  return "<script ${attrs.joinToString(" ")}></script>"
}

class EmbeddableChatWidgetController(
  val config: EmbeddableChatWidgetConfig,
  defaultOpen: Boolean = false,
  private val nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
  var isOpen by mutableStateOf(defaultOpen)
    private set

  var messages by mutableStateOf(
    config.greeting?.takeIf { it.isNotBlank() }?.let {
      listOf(EmbeddableChatMessage("greeting", ChatbotMessageRole.Assistant, it, nowMs()))
    } ?: emptyList(),
  )
    private set

  var unreadCount by mutableIntStateOf(0)
    private set

  var isStreaming by mutableStateOf(false)
    private set

  var error by mutableStateOf<String?>(null)
    private set

  private var seq = 0

  private fun nextId(prefix: String): String {
    seq += 1
    return "$prefix-${nowMs()}-$seq"
  }

  fun open() {
    isOpen = true
    unreadCount = 0
  }

  fun close() {
    isOpen = false
  }

  fun toggle() {
    if (isOpen) close() else open()
  }

  fun clearError() {
    error = null
  }

  fun receiveAssistantMessage(body: String) {
    val trimmed = body.trim()
    if (trimmed.isEmpty()) return
    messages = messages + EmbeddableChatMessage(nextId("a"), ChatbotMessageRole.Assistant, trimmed, nowMs())
    if (!isOpen) unreadCount += 1
  }

  fun sendMessage(
    text: String,
    streamEvents: List<EmbeddableChatStreamEvent> = emptyList(),
  ) {
    val trimmed = text.trim()
    if (trimmed.isEmpty() || isStreaming) return
    error = null
    val userMsg = EmbeddableChatMessage(nextId("u"), ChatbotMessageRole.User, trimmed, nowMs())
    if (streamEvents.isEmpty()) {
      messages = messages + userMsg
      return
    }
    val assistantId = nextId("a")
    messages = messages + userMsg + EmbeddableChatMessage(assistantId, ChatbotMessageRole.Assistant, "", nowMs())
    isStreaming = true
    var appendedAny = false
    for (event in streamEvents) {
      when (event) {
        is EmbeddableChatStreamEvent.Content -> {
          appendedAny = true
          messages =
            messages.map { item ->
              if (item.id == assistantId) item.copy(body = item.body + event.delta) else item
            }
        }
        is EmbeddableChatStreamEvent.Error -> {
          error = event.message.ifBlank { "Chat stream error" }
        }
        EmbeddableChatStreamEvent.Done -> {
          isStreaming = false
        }
      }
    }
    isStreaming = false
    if (appendedAny && !isOpen) unreadCount += 1
  }

  fun reset() {
    isStreaming = false
    error = null
    unreadCount = 0
    messages =
      config.greeting?.takeIf { it.isNotBlank() }?.let {
        listOf(EmbeddableChatMessage("greeting", ChatbotMessageRole.Assistant, it, nowMs()))
      } ?: emptyList()
  }
}

private fun parseWidgetColor(
  hex: String,
  fallback: Color,
): Color {
  if (!isValidHexColor(hex)) return fallback
  val rgb = hexToRgb(hex)
  return Color(rgb.r / 255f, rgb.g / 255f, rgb.b / 255f, rgb.a)
}

@Composable
fun MoleculeEmbeddableChatWidget(
  controller: EmbeddableChatWidgetController,
  onSend: ((String) -> Unit)? = null,
  showSnippetButton: Boolean = false,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  var input by remember { mutableStateOf("") }
  var showSnippet by remember { mutableStateOf(false) }

  val primaryColor = parseWidgetColor(controller.config.theme.primaryHex, MaterialTheme.colorScheme.primary)
  val onPrimaryColor = parseWidgetColor(controller.config.theme.primaryForegroundHex, MaterialTheme.colorScheme.onPrimary)
  val alignment =
    if (controller.config.position == EmbeddableChatWidgetPosition.BottomLeft) {
      Alignment.BottomStart
    } else {
      Alignment.BottomEnd
    }

  fun submit() {
    val trimmed = input.trim()
    if (trimmed.isEmpty() || controller.isStreaming) return
    input = ""
    if (onSend != null) {
      onSend(trimmed)
    } else {
      controller.sendMessage(trimmed)
    }
  }

  Box(modifier.fillMaxWidth(), contentAlignment = alignment) {
    if (!controller.isOpen) {
      Row(
        horizontalArrangement = Arrangement.spacedBy(gap / 4),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        FloatingActionButton(
          onClick = { controller.open() },
          containerColor = primaryColor,
          contentColor = onPrimaryColor,
          modifier = Modifier.semantics { contentDescription = "Open ${controller.config.brandName} chat" },
        ) {
          Text(t("chatWidget.open", "Chat"))
        }
        if (controller.unreadCount > 0) {
          MoleculeNotificationBadge(count = controller.unreadCount)
        }
      }
    } else {
      Card(
        modifier = Modifier.widthIn(max = 360.dp).fillMaxWidth(),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
      ) {
        Column(Modifier.fillMaxWidth()) {
          Row(
            Modifier
              .fillMaxWidth()
              .background(primaryColor)
              .padding(gap / 2),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Column {
              Text(controller.config.brandName, color = onPrimaryColor, style = MaterialTheme.typography.titleMedium)
              controller.config.brandLogo?.let { logo ->
                Text(logo, color = onPrimaryColor, style = MaterialTheme.typography.labelSmall)
              }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(gap / 4)) {
              if (showSnippetButton) {
                TextButton(onClick = { showSnippet = !showSnippet }) {
                  Text(t("chatWidget.embed", "Embed"), color = onPrimaryColor)
                }
              }
              TextButton(onClick = { controller.close() }) {
                Text(t("chatWidget.close", "Minimize"), color = onPrimaryColor)
              }
            }
          }

          if (showSnippet) {
            Surface(
              Modifier.fillMaxWidth().padding(gap / 2),
              color = MaterialTheme.colorScheme.surfaceVariant,
              shape = RoundedCornerShape(6.dp),
            ) {
              Text(
                generateEmbeddableChatSnippet(controller.config),
                Modifier.padding(gap / 2),
                style = MaterialTheme.typography.bodySmall,
              )
            }
          }

          Column(
            Modifier.fillMaxWidth().padding(gap / 2),
            verticalArrangement = Arrangement.spacedBy(gap / 2),
          ) {
            controller.error?.let { err ->
              Text(err, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }

            if (controller.messages.isEmpty()) {
              Text(t("chatWidget.empty", "Ask us anything."), style = MaterialTheme.typography.bodySmall)
            } else {
              for (msg in controller.messages) {
                val isUser = msg.role == ChatbotMessageRole.User
                Row(
                  Modifier.fillMaxWidth(),
                  horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
                ) {
                  Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = if (isUser) primaryColor else MaterialTheme.colorScheme.surfaceVariant,
                  ) {
                    Text(
                      text = msg.body,
                      modifier = Modifier.padding(gap / 2),
                      color = if (isUser) onPrimaryColor else MaterialTheme.colorScheme.onSurfaceVariant,
                      style = MaterialTheme.typography.bodyMedium,
                    )
                  }
                }
              }
            }

            if (controller.isStreaming) {
              Text("•••", style = MaterialTheme.typography.bodyMedium)
            }

            HorizontalDivider()

            Row(
              Modifier.fillMaxWidth(),
              horizontalArrangement = Arrangement.spacedBy(gap / 2),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              val widgetPlaceholder = t("chatWidget.placeholder", "Write a message…")
              OutlinedTextField(
                value = input,
                onValueChange = { input = it },
                modifier =
                  Modifier
                    .weight(1f)
                    .semantics { contentDescription = widgetPlaceholder }
                    .onPreviewKeyEvent { event ->
                      if (event.type == KeyEventType.KeyDown && event.key == ComposeKey.Enter && !event.isShiftPressed) {
                        submit()
                        true
                      } else {
                        false
                      }
                    },
                singleLine = true,
                placeholder = { Text(widgetPlaceholder) },
              )
              Button(
                onClick = { submit() },
                enabled = !controller.isStreaming && input.isNotBlank(),
              ) {
                Text(t("chatWidget.send", "Send"))
              }
            }
          }
        }
      }
    }
  }
}
