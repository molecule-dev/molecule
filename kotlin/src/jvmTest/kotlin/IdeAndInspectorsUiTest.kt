package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class IdeAndInspectorsUiTest {
  @get:Rule
  val compose = createComposeRule()

  private fun screen(content: @androidx.compose.runtime.Composable () -> Unit) {
    val theme = runBlocking { Res.readBytes("files/themes.json").decodeToString() }
    val tokens =
      Tokens(
        Json
          .parseToJsonElement(theme)
          .jsonArray
          .first()
          .jsonObject,
      )
    val strings = runBlocking { loadStrings("en") }
    compose.setContent {
      CompositionLocalProvider(LocalTokens provides tokens, LocalStrings provides strings) {
        MaterialTheme(content = content)
      }
    }
  }

  @Test
  fun ideWorkspaceActivityBarTabsResizeAndStatusBarMatchContract() {
    val provider = createIdeProvider()
    provider.openTab(IdeTab(id = "t1", title = "App.kt"))
    provider.openTab(IdeTab(id = "t2", title = "Main.kt", isDirty = true))
    var statusClicks = 0

    screen {
      MoleculeIdeWorkspace(
        provider = provider,
        panelContent = { panel -> Text("${panel.title} Body") },
        statusTrailing =
          listOf(
            IdeStatusBarItem(id = "branch", label = "main", tone = Tone.Success) { statusClicks++ },
          ),
      )
    }

    compose.onNodeWithText("Chat Body").assertIsDisplayed()
    compose.onNodeWithText("Editor Body").assertIsDisplayed()
    compose.onNodeWithText("Preview Body").assertIsDisplayed()
    compose.onNodeWithText("3/3 panels").assertIsDisplayed()

    compose.onNodeWithContentDescription("Hide Chat").performClick()
    compose.onNodeWithText("Chat Body").assertDoesNotExist()
    compose.onNodeWithText("2/3 panels").assertIsDisplayed()

    compose.onNodeWithContentDescription("Show Chat").performClick()
    compose.onNodeWithText("Chat Body").assertIsDisplayed()
    compose.onNodeWithText("3/3 panels").assertIsDisplayed()

    compose.onNodeWithContentDescription("App.kt").performClick()
    assertEquals("t1", provider.getState().activeTabId)

    compose.onNodeWithContentDescription("Pin Main.kt").performClick()
    assertTrue(
      provider
        .getState()
        .tabs
        .first { it.id == "t2" }
        .isPinned,
    )
    compose.onNodeWithContentDescription("Close Main.kt").assertDoesNotExist()

    compose.onNodeWithContentDescription("Close App.kt").performClick()
    assertEquals(listOf("t2"), provider.getState().tabs.map { it.id })

    val beforeSize = provider.getLayout().sizes[IdePanelPosition.Left]?.first() ?: 0.0
    compose.onNodeWithContentDescription("Resize chat").performClick()
    val afterSize = provider.getLayout().sizes[IdePanelPosition.Left]?.first() ?: 0.0
    assertTrue(afterSize > beforeSize)

    compose.onNodeWithText("main").performClick()
    assertEquals(1, statusClicks)
  }

  @Test
  fun ideDeviceFrameSelectorRotatesOnlyRotatableFrames() {
    var selectedDevice by mutableStateOf(DeviceFrame.None)
    var orientation by mutableStateOf(PreviewOrientation.Portrait)

    screen {
      MoleculeIdeDeviceFrameSelector(
        selected = selectedDevice,
        orientation = orientation,
        onSelectDevice = { next ->
          selectedDevice = next
          if (!isDeviceRotatable(next)) orientation = PreviewOrientation.Portrait
        },
        onToggleOrientation = { orientation = orientation.toggled() },
      )
    }

    compose.onNodeWithText("Landscape").assertDoesNotExist()
    compose.onNodeWithText("Tablet").performClick()
    assertEquals(DeviceFrame.Tablet, selectedDevice)
    compose.onNodeWithText("Landscape").assertIsDisplayed()
    compose.onNodeWithText("Landscape").performClick()
    assertEquals(PreviewOrientation.Landscape, orientation)
    compose.onNodeWithText("Portrait").assertIsDisplayed()

    compose.onNodeWithText("Desktop").performClick()
    assertEquals(DeviceFrame.Desktop, selectedDevice)
    assertEquals(PreviewOrientation.Portrait, orientation)
    compose.onNodeWithText("Portrait").assertDoesNotExist()
    compose.onNodeWithText("Landscape").assertDoesNotExist()
  }

  @Test
  fun httpInspectorModelFilteringCurlExportDiffAndUiMatchContract() {
    assertEquals(Tone.Success, httpStatusTone(200))
    assertEquals(Tone.Info, httpStatusTone(302))
    assertEquals(Tone.Warning, httpStatusTone(404))
    assertEquals(Tone.Error, httpStatusTone(503))

    val reqGet =
      HttpInspectorRequest(
        id = "r1",
        method = HttpInspectorMethod.Get,
        url = "https://api.test/users",
        headers = listOf(HttpInspectorHeader("Accept", "application/json")),
        body = "ignored",
      )
    val reqPost =
      HttpInspectorRequest(
        id = "r2",
        method = HttpInspectorMethod.Post,
        url = "https://api.test/orders",
        headers = listOf(HttpInspectorHeader("Authorization", "Bearer tok")),
        body = """{"item":"O'Reilly"}""",
      )
    val getCurl = exportRequestAsCurl(reqGet)
    assertTrue(getCurl.contains("-X GET 'https://api.test/users'"))
    assertFalse(getCurl.contains("--data-raw"))
    val postCurl = exportRequestAsCurl(reqPost)
    assertTrue(postCurl.contains("-X POST 'https://api.test/orders'"))
    assertTrue(postCurl.contains("-H 'Authorization: Bearer tok'"))
    assertTrue(postCurl.contains("--data-raw '{\"item\":\"O'\\''Reilly\"}'"))

    val entries =
      listOf(
        HttpInspectorEntry(reqGet, HttpInspectorResponse(200, "OK", 15L, """{"ok":true}""")),
        HttpInspectorEntry(reqPost, HttpInspectorResponse(500, "Error", 90L, """{"error":"boom"}""")),
      )
    assertEquals(1, filterHttpEntries(entries, HttpInspectorFilter(onlyErrors = true)).size)
    assertEquals(1, filterHttpEntries(entries, HttpInspectorFilter(methods = setOf(HttpInspectorMethod.Get))).size)
    assertEquals(1, filterHttpEntries(entries, HttpInspectorFilter(query = "boom")).size)

    val diff =
      diffHttpResponses(
        HttpInspectorResponse(
          statusCode = 200,
          body = "line1\nline2",
          headers = listOf(HttpInspectorHeader("X-Old", "1"), HttpInspectorHeader("Content-Type", "text/plain")),
        ),
        HttpInspectorResponse(
          statusCode = 201,
          body = "line1\nline3",
          headers = listOf(HttpInspectorHeader("X-New", "2"), HttpInspectorHeader("Content-Type", "application/json")),
        ),
      )
    assertTrue(diff.statusChanged)
    assertEquals(listOf("X-New"), diff.addedHeaders.map { it.key })
    assertEquals(listOf("X-Old"), diff.removedHeaders.map { it.key })
    assertEquals(1, diff.changedHeaders.size)
    assertTrue(diff.bodyDiff.any { it.kind == InspectorDiffKind.Removed && it.text == "line2" })
    assertTrue(diff.bodyDiff.any { it.kind == InspectorDiffKind.Added && it.text == "line3" })

    var method by mutableStateOf(HttpInspectorMethod.Get)
    var url by mutableStateOf("https://api.example.com/v1/items")
    var headers by mutableStateOf(emptyList<HttpInspectorHeader>())
    var body by mutableStateOf("""{"name":"demo"}""")
    var sending by mutableStateOf(false)
    var response by mutableStateOf<HttpInspectorResponse?>(null)
    var sendCount = 0
    var lastCurl = ""

    screen {
      Column(Modifier.verticalScroll(rememberScrollState())) {
        MoleculeHttpInspector(
          method = method,
          onMethodChange = { method = it },
          url = url,
          onUrlChange = { url = it },
          headers = headers,
          onHeadersChange = { headers = it },
          body = body,
          onBodyChange = { body = it },
          onSend = {
            sendCount++
            response = HttpInspectorResponse(201, "Created", 42L, """{"id":"item-1"}""")
          },
          sending = sending,
          response = response,
          onExportCurl = { lastCurl = it },
        )
      }
    }

    compose.onNodeWithText("Body").assertDoesNotExist()
    compose.onNodeWithText("+ Add header").performClick()
    assertEquals(1, headers.size)
    compose.onNodeWithContentDescription("Remove header 0").performClick()
    assertEquals(0, headers.size)

    compose.onNodeWithText("GET").performClick()
    compose.onNodeWithText("POST").performClick()
    assertEquals(HttpInspectorMethod.Post, method)
    compose.onNodeWithText("Body").assertIsDisplayed()

    compose.onNodeWithText("Copy cURL").performClick()
    assertTrue(lastCurl.contains("-X POST"))

    compose.onNodeWithText("Send").performClick()
    assertEquals(1, sendCount)
    compose.onNodeWithText("201 Created").assertIsDisplayed()
    compose.onNodeWithText("42ms").assertIsDisplayed()
    compose.onNodeWithText("""{"id":"item-1"}""").assertIsDisplayed()

    sending = true
    compose.onNodeWithText("Sending…").assertIsNotEnabled()
  }

  @Test
  fun webhookInspectorModelHmacVerificationReplayAndUiMatchContract() {
    val emptyHex = sha256Bytes(ByteArray(0)).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
    assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", emptyHex)
    val abcHex = sha256Bytes("abc".encodeToByteArray()).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
    assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", abcHex)
    assertEquals(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
      hmacSha256Hex("Jefe", "what do ya want for nothing?"),
    )

    val payload = """{"event":"invoice.paid","amount":4900}"""
    val secret = "whsec_test_secret"
    val sig = hmacSha256Hex(secret, payload)
    assertTrue(verifyWebhookHmacSignature(payload, secret, sig))
    assertTrue(verifyWebhookHmacSignature(payload, secret, "sha256=$sig"))
    assertFalse(verifyWebhookHmacSignature(payload, "wrong_secret", "sha256=$sig"))
    assertFalse(verifyWebhookHmacSignature("$payload ", secret, "sha256=$sig"))

    val stripeSig = "t=1700000000,v1=${hmacSha256Hex(secret, "1700000000.$payload")}"
    assertTrue(verifyWebhookHmacSignature(payload, secret, stripeSig))
    assertFalse(verifyWebhookHmacSignature(payload, secret, "t=1700000001,v1=$sig"))

    val endpoint =
      WebhookEndpoint(id = "ep-1", url = "https://hooks.example.test/receive", events = listOf("payment.failed"), secret = secret)
    val deliveries =
      listOf(
        WebhookDelivery(
          id = "d1",
          eventType = "payment.succeeded",
          timestamp = "12:00:01",
          statusCode = 200,
          status = WebhookDeliveryStatus.Success,
          durationMs = 85L,
          requestBody = buildJsonObject { put("paid", true) },
          responseBody = "OK",
          attempt = 1,
        ),
        WebhookDelivery(
          id = "d2",
          eventType = "payment.pending",
          timestamp = "12:00:05",
          statusCode = 202,
          status = WebhookDeliveryStatus.Pending,
        ),
        WebhookDelivery(
          id = "d3",
          eventType = "payment.failed",
          timestamp = "12:00:10",
          statusCode = 500,
          status = WebhookDeliveryStatus.Failure,
          durationMs = 310L,
          requestBody = """{"charge":"ch_123"}""",
          responseBody = """{"error":"timeout"}""",
          attempt = 2,
        ),
      )

    val replay = buildWebhookReplayRequest(deliveries[2], endpoint)
    assertEquals(3, replay.attempt)
    val replaySig = replay.headers.first { it.key == "X-Webhook-Signature" }.value
    assertTrue(verifyWebhookHmacSignature(replay.payload, secret, replaySig))

    assertEquals(1, filterWebhookDeliveries(deliveries, status = WebhookDeliveryStatus.Failure).size)
    assertEquals(1, filterWebhookDeliveries(deliveries, query = "ch_123").size)

    var selectedId by mutableStateOf<String?>(null)
    val retried = mutableListOf<String>()

    screen {
      Column(Modifier.verticalScroll(rememberScrollState())) {
        MoleculeWebhookInspector(
          deliveries = deliveries,
          selectedId = selectedId,
          onSelect = { d -> selectedId = if (selectedId == d.id) null else d.id },
          onRetry = { d -> retried.add(d.id) },
        )
      }
    }

    compose.onNodeWithText("payment.succeeded").assertIsDisplayed()
    compose.onNodeWithText("payment.pending").assertIsDisplayed()
    compose.onNodeWithText("payment.failed").assertIsDisplayed()
    compose.onNodeWithText("#2").assertIsDisplayed()
    compose.onNodeWithText("310ms").assertIsDisplayed()

    compose.onNodeWithContentDescription("Retry payment.succeeded").assertDoesNotExist()
    compose.onNodeWithContentDescription("Retry payment.pending").assertDoesNotExist()
    compose.onNodeWithContentDescription("Retry payment.failed").performClick()
    assertEquals(listOf("d3"), retried)
    assertEquals(null, selectedId)

    compose.onNodeWithText("payment.failed").performClick()
    assertEquals("d3", selectedId)
    compose.onNodeWithText("Request").assertIsDisplayed()
    compose.onNodeWithText("Response").assertIsDisplayed()
    compose.onNodeWithText("""{"charge":"ch_123"}""").assertIsDisplayed()
    compose.onNodeWithText("""{"error":"timeout"}""").assertIsDisplayed()

    compose.onNodeWithText("payment.failed").performClick()
    assertEquals(null, selectedId)
    compose.onNodeWithText("""{"charge":"ch_123"}""").assertDoesNotExist()
  }
}
