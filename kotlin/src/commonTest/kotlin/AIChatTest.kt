package dev.molecule

import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AIChatTest {
  @Test
  fun historyConvergenceNeverRewindsLiveProgressAndDedupsLocalUserEchoes() {
    assertEquals("the assistant", DEFAULT_AGENT_NAME)
    assertEquals("the IDE", DEFAULT_PRODUCT_NAME)
    assertEquals(ToolCallStatus.Error, deriveToolStatus(buildJsonObject { put("error", "boom") }))
    assertEquals(ToolCallStatus.Done, deriveToolStatus(buildJsonObject { put("ok", true) }))
    assertFalse(isResolvedToolOutput(buildJsonObject { put("status", "awaiting_response") }))
    assertTrue(isResolvedToolOutput(buildJsonObject { put("status", "completed") }))

    val localUser = AIChatMessage("user-1", ChatRole.User, "build app", 10L)
    val localAssistant =
      AIChatMessage(
        id = "srv-a1",
        role = ChatRole.Assistant,
        content = "Hello world from live stream",
        timestamp = 20L,
        isStreaming = true,
        toolCalls = listOf(ToolCall("tc1", "ask_user", output = JsonPrimitive("Yes"), status = ToolCallStatus.Done)),
      )
    val localCard = AIChatMessage("card-1", ChatRole.System, "", 25L, cardEvent = CardEvent.Skills(2))

    val serverHistory =
      listOf(
        AIChatMessage("srv-u1", ChatRole.User, "build app", 10L),
        AIChatMessage(
          id = "srv-a1",
          role = ChatRole.Assistant,
          content = "Hello",
          timestamp = 20L,
          isStreaming = false,
          toolCalls =
            listOf(
              ToolCall(
                "tc1",
                "ask_user",
                output = buildJsonObject { put("status", "awaiting_response") },
                status = ToolCallStatus.Done,
              ),
            ),
        ),
      )

    val converged = convergeHistory(listOf(localUser, localAssistant, localCard), serverHistory)
    assertEquals(listOf("srv-u1", "srv-a1", "card-1"), converged.map { it.id })
    assertEquals("Hello world from live stream", converged[1].content)
    assertTrue(converged[1].isStreaming)
  }

  @Test
  fun httpChatProviderHandlesResumeRetryConflictBackoffSideChannelQueueAndHistory() =
    runTest {
      val requests = mutableListOf<ChatHttpRequest>()
      var postCalls = 0
      val transport =
        ChatHttpTransport { req ->
          requests.add(req)
          when {
            req.method == "POST" && req.url.endsWith("-abort?conv=1") -> ChatHttpResponse(200)
            req.method == "POST" && req.url.endsWith("-queue?conv=1") ->
              ChatHttpResponse(
                status = 200,
                bodyText = """{"message":{"id":"q1","role":"user","content":"next","timestamp":99,"queued":true}}""",
              )
            req.method == "PATCH" && req.url.endsWith("-queue?conv=1") -> ChatHttpResponse(200, bodyText = "{}")
            req.method == "DELETE" && req.url.endsWith("-queue?conv=1") -> ChatHttpResponse(200, bodyText = "{}")
            req.method == "GET" ->
              ChatHttpResponse(
                status = 200,
                bodyText =
                  """
                  {
                    "streaming": true,
                    "mode": "plan",
                    "messages": [
                      {
                        "id": "m1",
                        "role": "assistant",
                        "content": "Done",
                        "timestamp": "2026-12-12T00:00:00Z",
                        "toolCalls": [{"id": "t1", "name": "run", "output": {"error": "bad"}}]
                      }
                    ]
                  }
                  """.trimIndent(),
              )
            req.method == "POST" && req.headers["Accept"] == "text/event-stream" -> {
              postCalls++
              if (postCalls == 1) {
                ChatHttpResponse(503, headers = mapOf("Retry-After" to "0"))
              } else {
                ChatHttpResponse(
                  status = 200,
                  chunks =
                    flowOf(
                      "id: evt-42\n",
                      "data: {\"type\":\"message_start\",\"id\":\"m-live\",\"timestamp\":100}\n",
                      "data: {\"type\":\"text\",\"content\":\"resumed\"}\n",
                      "data: {\"type\":\"done\",\"usage\":{\"outputTokens\":3}}\n",
                    ),
                )
              }
            }
            req.method == "POST" && req.body
              ?.get("message")
              ?.jsonPrimitive
              ?.content == "conflict-terminal" ->
              ChatHttpResponse(409, bodyText = """{"error":"Deleting","errorKey":"project.deleting"}""")
            else ->
              ChatHttpResponse(
                status = 200,
                chunks = flowOf("data: {\"type\":\"text\",\"content\":\"ok\"}\ndata: {\"type\":\"done\"}\n"),
              )
          }
        }

      val provider =
        HttpChatProvider(
          transport = transport,
          baseUrl = "https://api.example",
          conflictBaseDelayMs = 1L,
          resumeBaseDelayMs = 1L,
        )
      val config = ChatConfig(endpoint = "/chat?conv=1", resume = true, lastEventId = "evt-10")
      val events = mutableListOf<ChatStreamEvent>()
      provider.sendMessage("go", config, { events.add(it) })
      assertEquals("evt-42", provider.getLastEventId())
      assertEquals("evt-10", requests.first().headers["Last-Event-ID"])
      assertTrue(events.any { it is ChatStreamEvent.Text && it.content == "resumed" })

      val terminalEvents = mutableListOf<ChatStreamEvent>()
      provider.sendMessage("conflict-terminal", ChatConfig(endpoint = "/chat?conv=1"), { terminalEvents.add(it) })
      val err = terminalEvents.single() as ChatStreamEvent.Error
      assertEquals(409, err.status)
      assertEquals("Deleting", err.message)

      val queuedEvents = mutableListOf<ChatStreamEvent>()
      provider.queueMessage("next", ChatConfig(endpoint = "/chat?conv=1"), { queuedEvents.add(it) }, messageId = "q1")
      assertEquals("q1", (queuedEvents.single() as ChatStreamEvent.CompleteMessage).message.id)
      provider.editQueuedMessage("q1", "updated", ChatConfig(endpoint = "/chat?conv=1"))
      provider.deleteQueuedMessage("q1", ChatConfig(endpoint = "/chat?conv=1"))
      provider.abortOnServer(ChatConfig(endpoint = "/chat?conv=1"), conversationId = "c1", userInitiated = true)

      val history = provider.loadHistory(ChatConfig(endpoint = "/chat?conv=1"))
      assertTrue(provider.isServerStreaming)
      assertEquals("plan", provider.lastMeta["mode"]?.jsonPrimitive?.content)
      assertEquals(
        ToolCallStatus.Error,
        history
          .single()
          .toolCalls
          ?.single()
          ?.status,
      )
      assertEquals(2, history.single().blocks?.size)

      val session = ChatSession(provider, endpoint = "/chat?conv=1", nowMs = { 500L })
      session.reconcileHistory()
      assertEquals(1, session.getState().messages.size)
      assertTrue(session.getState().isRemoteStreaming)
      session.sendMessage("hello")
      assertFalse(session.getState().isLoading)
      assertTrue(session.getState().messages.any { it.content == "ok" })
    }
}
