package dev.molecule

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.IntSize
import dev.molecule.resources.Res
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PartialFeaturesParityTest {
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
  fun localBlobStoreWebProviderHandlesFallbackSupersedeQuotaClosedAndMemory() =
    runTest {
      val provider = SimulatedWebBlobProvider(namespace = "app_blobs", supersede = true, simulate = BlobSimulate(opfsBlocked = true))
      val idbStore = provider.open("acct-1")
      assertEquals(BlobBackend.IndexedDb, idbStore.info.backend)
      assertEquals(2, idbStore.info.attempts.size)
      assertFalse(idbStore.info.attempts[0].ok)
      assertTrue(idbStore.info.attempts[1].ok)
      idbStore.put("doc", "hello".encodeToByteArray())
      assertTrue(provider.hasIndexedDbData("acct-1"))
      idbStore.close()
      assertFailsWith<LocalBlobError> { idbStore.get("doc") }
      assertFailsWith<LocalBlobError> { idbStore.info }

      val blocked =
        SimulatedWebBlobProvider(
          simulate = BlobSimulate(opfsBlocked = true, indexedDbBlocked = true),
        )
      val err = assertFailsWith<LocalBlobError> { blocked.open("acct-1") }
      assertEquals(BlobErrorCode.Unavailable, err.code)

      val quotaProvider = SimulatedWebBlobProvider(simulate = BlobSimulate(quotaBytes = 4L))
      val quotaStore = quotaProvider.open("acct-q")
      val qErr = assertFailsWith<LocalBlobError> { quotaStore.put("big", ByteArray(8)) }
      assertEquals(BlobErrorCode.QuotaExceeded, qErr.code)

      val mem = MemoryBlobProvider().open("mem-1")
      assertEquals(BlobBackend.Memory, mem.info.backend)
      mem.put("k", flowOf(byteArrayOf(1, 2), byteArrayOf(3)))
      assertTrue(mem.has("k"))
      assertEquals(3L, mem.usage().bytes)
      mem.destroy()
      assertEquals(shardFor("k-test"), shardFor("k-test"))
    }

  @Test
  fun actionMenuAnnouncementBarAndSettingsActionsBarMatchContract() {
    var clicked = 0
    var saved = 0
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeActionMenu(
          items =
            listOf(
              MenuAction("edit", "Edit", divider = true) { clicked++ },
              MenuAction("rel", "Relative", href = "/items/1"),
            ),
          alignEnd = false,
          triggerLabel = "Row Menu",
        )
        MoleculeAnnouncementBar(
          message = "Spring launch",
          announcementKind = AnnouncementKind.Promo,
          dismissible = false,
        )
        MoleculeSettingsActionsBar(
          onSave = { saved++ },
          disabled = true,
          sticky = true,
          leading = { Text("Draft") },
        )
      }
    }
    compose.onNodeWithText("Row Menu").performClick()
    compose.onNodeWithText("Edit").performClick()
    assertEquals(1, clicked)
    compose.onNodeWithText("Spring launch").assertIsDisplayed()
    compose.onNodeWithText("Dismiss").assertDoesNotExist()
    compose.onNodeWithText("Draft").assertIsDisplayed()
    compose.onNodeWithText("Save changes").assertIsNotEnabled()
    assertEquals(0, saved)
  }

  @Test
  fun adjustmentSliderUtilitiesScientificStepAndCustomResetMatchContract() {
    assertEquals(0.0, defaultResetValue(-50.0, true))
    assertEquals(10.0, defaultResetValue(10.0, false))
    assertEquals("0%", defaultFormatter("%")(-0.0))
    assertEquals(0.5, keyboardNudge(0.05, true), 1e-9)
    assertEquals(0.05, keyboardNudge(0.05, false), 1e-9)
    assertEquals(0.00002, clampStep(0.000019, 0.0, 1.0, 1e-5), 1e-9)

    var resetCalls = 0
    screen {
      MoleculeAdjustmentSlider(
        label = "Exposure",
        value = 0.0,
        onReset = { resetCalls++ },
        onChange = {},
      )
    }
    compose.onNodeWithText("Reset Exposure").performClick()
    assertEquals(1, resetCalls)
  }

  @Test
  fun audioPlayerCaptionsLiveRegionVolumeRestoreAndPauseOnEndMatchContract() {
    var volumeHistory = mutableListOf<Float>()
    var pausedCalls = 0
    var endedCalls = 0
    val player =
      object : AudioPlayer {
        override var positionMs = 0L
        override val durationMs = 1000L

        override suspend fun play() {
          positionMs = 1000L
        }

        override fun pause() {
          pausedCalls++
        }

        override fun seek(positionMs: Long) {
          this.positionMs = positionMs
        }

        override fun volume(level: Float) {
          volumeHistory.add(level)
        }

        override fun close() = Unit
      }
    screen {
      MoleculeAudioPlayer(
        player = player,
        title = "Podcast",
        captions = listOf(WebVttCue(0.0, 2.0, "Hello caption")),
        captionsLang = "en",
        defaultVolume = 0.6f,
        onPause = { pausedCalls++ },
        onEnded = { endedCalls++ },
      )
    }
    compose
      .onNode(SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Polite))
      .assertIsDisplayed()
    compose.onNodeWithText("Mute").performClick()
    compose.onNodeWithText("Unmute").performClick()
    compose.runOnIdle {
      assertTrue(volumeHistory.contains(0f))
      assertEquals(0.6f, volumeHistory.last(), 0.01f)
    }
    compose.onNodeWithText("Play").performClick()
    compose.waitUntil(timeoutMillis = 2000) { endedCalls == 1 }
    assertTrue(pausedCalls >= 1)
  }

  @Test
  fun authModalHelpersAndAuthShellSplitMatchContract() {
    assertEquals(AuthMode.Login, authModeForHref("/login?next=/app"))
    assertEquals(AuthMode.Signup, authModeForHref("https://molecule.dev/signup#top"))
    assertNull(authModeForHref("/about"))
    assertEquals("/pricing", upgradePathForHref("/pricing?plan=pro"))
    assertEquals("molecule.auth.form-state", DEFAULT_AUTH_FORM_STATE_KEY)

    val form = AuthFormState(initial = mapOf("email" to "a@b.com", "password" to "secret"))
    assertEquals("a@b.com", form.fields["email"])
    assertNull(form.fields["password"])
    screen {
      MoleculeAuthShellSplit(
        panel = { Text("Marketing Panel") },
        content = { Text("Sign In Form") },
        form = form,
      )
    }
    compose.onNodeWithText("Marketing Panel").assertIsDisplayed()
    compose.onNodeWithText("Sign In Form").assertIsDisplayed()
  }

  @Test
  fun bulkActionToolbarChartsFileDropzoneKanbanMapsRichTextAndSurveyMatchContract() {
    // Bulk toolbar
    var archived = 0
    screen {
      MoleculeBulkActionToolbar(
        count = 2,
        actions = listOf(BulkAction("archive", "Archive", { archived++ })),
        position = BulkToolbarPosition.StickyTop,
      )
    }
    compose.onNodeWithText("Archive").performClick()
    assertEquals(1, archived)

    // Charts palettes, shorthands, and 14 chart types
    assertEquals(14, ChartType.entries.size)
    assertEquals(8, generateChartColors(8, "vivid").size)
    assertEquals(chartColor(0, "default"), chartColor(8, "default"))
    val series = listOf(ChartSeries("s1", "S1", listOf(ChartPoint(0.0, 5.0), ChartPoint(1.0, 10.0))))
    assertEquals(ChartType.Line, composeCharts.createLineChart("L", series).config.type)
    assertEquals(ChartType.Bar, composeCharts.createBarChart("B", series).config.type)
    assertEquals(ChartType.Pie, composeCharts.createPieChart("P", series).config.type)
    assertEquals(ChartType.Doughnut, composeCharts.createDoughnutChart("D", series).config.type)
    assertEquals(ChartType.Area, composeCharts.createAreaChart("A", series).config.type)
    assertEquals(ChartType.Scatter, composeCharts.createScatterChart("S", series).config.type)
    assertEquals(ChartType.Radar, composeCharts.createRadarChart("R", series).config.type)

    // Map utilities, drawing backend, and MapController flyTo / openPopup
    val p1 = GeoPoint(37.7749, -122.4194)
    val p2 = GeoPoint(34.0522, -118.2437)
    val bounds = calculateGeoBounds(listOf(p1, p2))
    val center = calculateGeoCenter(listOf(p1, p2))
    assertTrue(isWithinGeoBounds(center, bounds))
    assertEquals(8, defaultMapStyles.size)
    assertTrue(pointInRect(Offset(5f, 5f), Offset(0f, 0f), Offset(10f, 10f)))
    assertFalse(pointInRect(Offset(15f, 5f), Offset(0f, 0f), Offset(10f, 10f)))
    val projected = IdentityMapDrawingBackend.project(p1)
    assertEquals(p1.longitude, IdentityMapDrawingBackend.unproject(projected).longitude, 1e-4)
    val mapCtrl = composeMaps.createMap(Viewport(p1, 5.0))
    mapCtrl.resize(IntSize(400, 300))
    mapCtrl.flyTo(p2, 9.0)
    assertEquals(9.0, mapCtrl.viewport.zoom)
    mapCtrl.openPopup("custom", p2, "LA")
    assertEquals("LA", mapCtrl.popup?.popup)

    // RichText XSS sanitization, adjacent span toggle, and controller contract
    val sanitized = htmlToRichTextValue("<p onclick=\"evil()\">Hi<script>alert(1)</script> <a href=\"javascript:void(0)\">x</a></p>")
    assertFalse(sanitized.html.contains("<script"))
    assertFalse(sanitized.html.contains("onclick"))
    assertFalse(sanitized.html.contains("javascript:"))
    assertEquals("Hi x", sanitized.text)
    assertEquals("<p>&lt;b&gt;a&lt;/b&gt;</p>", textToRichTextValue("<b>a</b>").html)
    val adjacentBold =
      TextFieldValue(
        annotatedString =
          buildAnnotatedString {
            append("ABCD")
            addStyle(SpanStyle(fontWeight = FontWeight.Bold), 0, 2)
            addStyle(SpanStyle(fontWeight = FontWeight.Bold), 2, 4)
          },
        selection = TextRange(0, 4),
      )
    val toggledOff = adjacentBold.formatSelection(TextFormat.Bold)
    assertTrue(toggledOff.annotatedString.spanStyles.isEmpty())

    val editor = ComposeRichTextProvider.createEditor(RichTextEditorOptions(initialValue = createEmptyRichTextValue()))
    var changes = 0
    val off = editor.on(RichTextEventType.TextChange) { changes++ }
    editor.insertText(0, "Hello")
    editor.insertHtml(5, " <strong>world</strong><script>bad()</script>")
    assertEquals("Hello world", editor.getText())
    assertFalse(editor.getHtml().contains("<script"))
    editor.formatText(0, 5, RichTextFormatType.Bold, true)
    editor.removeFormat(0, 5)
    editor.deleteText(5, 6)
    assertEquals("Hello", editor.getText())
    editor.focus()
    assertTrue(editor.hasFocus())
    editor.blur()
    assertFalse(editor.hasFocus())
    editor.disable()
    assertFalse(editor.isEnabled())
    off()
    editor.destroy()
    assertTrue(changes >= 4)
    assertEquals(3, ComposeRichTextProvider.getToolbarPresets().size)
  }

  @Test
  fun statelessKanbanDropzoneMapDrawingAndSurveyNpsRenderCorrectly() {
    var clickedCard = ""
    var npsAnswer by mutableStateOf<SurveyAnswer?>(null)
    val drawing = MapDrawing(onChange = {})
    val picker = FilePickerProvider { emptyList() }
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeKanbanBoard(
          columns = listOf(KanbanColumn("todo", "To Do", listOf(KanbanCard("c1", "Ship Kotlin")))),
          title = { it },
          onCardClick = { card, _ -> clickedCard = card.id },
        )
        MoleculeFileDropzone(
          picker = picker,
          onFiles = {},
          drops = flowOf(),
        )
        MoleculeMapDrawingToolbar(drawing)
        MoleculeSurveyQuestion(
          question = SurveyQuestion("q-nps", "Recommend?", QuestionType.Scale.nps(), required = true),
          value = npsAnswer,
          onChange = { npsAnswer = it },
        )
      }
    }
    compose.onNodeWithText("Ship Kotlin").performClick()
    assertEquals("c1", clickedCard)
    compose.onNodeWithText("Drop files here or click to browse").assertIsDisplayed()
    compose.onNodeWithText("Pin").performClick()
    assertEquals(DrawingTool.Pin, drawing.tool)
    compose.onNodeWithText("Not at all likely").assertIsDisplayed()
    compose.onNodeWithText("Extremely likely").assertIsDisplayed()
    compose.onNodeWithText("9").performClick()
    assertEquals(SurveyAnswer.Rating(9), npsAnswer)
  }
}
