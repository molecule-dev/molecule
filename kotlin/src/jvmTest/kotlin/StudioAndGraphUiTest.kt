package dev.molecule

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class StudioAndGraphUiTest {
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
  fun audioEffectsRackAddsEffectTogglesBypassAndSavesLoadsPreset() {
    val controller = AudioEffectsRackController()
    screen {
      MoleculeAudioEffectsRack(controller = controller)
    }
    compose.onNodeWithText("No effects in chain — add one to get started.").assertIsDisplayed()

    compose.onNodeWithText("+ EQ").performClick()
    assertEquals(1, controller.effects.size)
    compose.onNodeWithText("Active").assertIsDisplayed()

    compose.onNodeWithText("Bypass").performClick()
    assertFalse(controller.effects.first().enabled)
    compose.onNodeWithText("Bypassed").assertIsDisplayed()

    compose.onNodeWithText("Save Preset").performClick()
    compose.onNodeWithText("Preset 1").assertIsDisplayed()

    compose.onNodeWithText("+ Reverb").performClick()
    assertEquals(2, controller.effects.size)

    compose.onNodeWithText("Preset 1").performClick()
    assertEquals(1, controller.effects.size)
  }

  @Test
  fun audioMixerTogglesMuteSoloAndRendersMasterBus() {
    val controller =
      AudioMixerController(
        initialChannels =
          listOf(
            AudioMixerChannel("ch1", "Drums", level = 0.8, peakLevel = 0.6),
            AudioMixerChannel("ch2", "Bass", level = 0.75, peakLevel = 0.4),
          ),
        exclusiveSolo = true,
      )
    screen {
      MoleculeAudioMixer(controller = controller)
    }
    compose.onNodeWithTag("mixer-master-bus").assertIsDisplayed()
    compose.onNodeWithText("Drums").assertIsDisplayed()
    compose.onNodeWithText("Bass").assertIsDisplayed()

    compose.onNodeWithTag("mixer-solo-ch1").performClick()
    assertTrue(controller.channels.first { it.id == "ch1" }.solo)
    assertEquals(0.0, controller.effectiveGain("ch2"), 1e-9)

    compose.onNodeWithTag("mixer-mute-ch2").performClick()
    assertTrue(controller.channels.first { it.id == "ch2" }.muted)

    compose.onNodeWithTag("mixer-master-mute").performClick()
    compose.onNodeWithText("Muted").assertIsDisplayed()
    assertEquals(0.0, controller.effectiveGain("ch1"), 1e-9)
  }

  @Test
  fun pianoRollQuantizesTransposesAndSwitchesSnapScale() {
    val controller =
      PianoRollController(
        initialNotes = listOf(MidiNoteItem("n1", pitch = 60, startBeat = 0.37, durationBeats = 0.88)),
        initialSnap = PianoRollSnap.Eighth,
      )
    screen {
      MoleculePianoRoll(controller = controller)
    }
    compose.onNodeWithTag("piano-roll-grid").assertIsDisplayed()

    compose.onNodeWithText("Quantize").performClick()
    assertEquals(0.5, controller.notes.first().startBeat, 1e-6)
    assertEquals(1.0, controller.notes.first().durationBeats, 1e-6)

    compose.onNodeWithText("+1 st").performClick()
    assertEquals(61, controller.notes.first().pitch)

    compose.onNodeWithText("Major").performClick()
    assertEquals(MusicalScale.Major, controller.scale)

    compose.onNodeWithText("Add C4").performClick()
    compose.onNodeWithText("Notes: 2").assertIsDisplayed()
  }

  @Test
  fun trackLaneSelectsSplitsAndLoopsClips() {
    val controller =
      TrackLaneController(
        id = "lane-1",
        name = "Lead Synth",
        initialClips = listOf(TrackClip("c1", startTime = 0.0, duration = 4.0, label = "Intro")),
        initialAutomation = listOf(TrackAutomationPoint(0.0, 0.3), TrackAutomationPoint(4.0, 0.9)),
      )
    screen {
      MoleculeTrackLane(controller = controller)
    }
    compose.onNodeWithTag("track-lane-canvas-lane-1").assertIsDisplayed()
    compose.onNodeWithText("Lead Synth").assertIsDisplayed()

    compose.onNodeWithText("Split Clip").performClick()
    assertEquals(2, controller.clips.size)

    compose.onNodeWithText("Loop Off").performClick()
    assertTrue(controller.clips.first().loopEnabled)
    compose.onNodeWithText("Loop On").assertIsDisplayed()
  }

  @Test
  fun videoTimelineDisplaysTimecodeSwitchesModeAndSplitsClip() {
    val controller =
      VideoTimelineController(
        initialTracks =
          listOf(
            VideoTimelineTrack(
              id = "v1",
              kind = VideoTrackKind.Video,
              clips = listOf(TrackClip("clip-1", startTime = 0.0, duration = 10.0, label = "Scene 1")),
            ),
            VideoTimelineTrack(
              id = "a1",
              kind = VideoTrackKind.Audio,
              clips = listOf(TrackClip("clip-2", startTime = 0.0, duration = 10.0, label = "Bed")),
            ),
          ),
        duration = 30.0,
        fps = 24.0,
      )
    controller.seek(2.5)
    screen {
      MoleculeVideoTimeline(controller = controller)
    }
    compose.onNodeWithText("00:00:02:12").assertIsDisplayed()

    compose.onNodeWithText("Insert").performClick()
    assertEquals(VideoTimelineMode.Insert, controller.mode)

    compose.onNodeWithText("Ripple").performClick()
    assertEquals(VideoTimelineMode.Ripple, controller.mode)

    compose.onNodeWithText("Razor Split").performClick()
    assertEquals(
      2,
      controller.tracks
        .first { it.id == "v1" }
        .clips.size,
    )

    compose.onNodeWithText("Ripple Delete").performClick()
    assertEquals(
      1,
      controller.tracks
        .first { it.id == "v1" }
        .clips.size,
    )
  }

  @Test
  fun barcodeScannerTogglesTorchFiltersFormatsAndValidatesManualEntry() {
    val controller = BarcodeScannerController(continuous = true)
    val scanned = mutableListOf<BarcodeScanRecord>()
    screen {
      MoleculeBarcodeScanner(
        controller = controller,
        onScan = { scanned.add(it) },
      )
    }
    compose.onNodeWithTag("barcode-scanner-viewfinder").assertIsDisplayed()
    compose.onNodeWithText("Torch Off").performClick()
    assertTrue(controller.torchEnabled)
    compose.onNodeWithText("Torch On").assertIsDisplayed()

    compose.onNodeWithTag("barcode-manual-input").performTextInput("4006381333932")
    compose.onNodeWithText("Submit").performClick()
    compose.onNodeWithText("Invalid EAN-13 code").assertIsDisplayed()
    assertTrue(scanned.isEmpty())

    compose.onNodeWithTag("barcode-manual-input").performTextReplacement("4006381333931")
    compose.onNodeWithText("Submit").performClick()
    compose.onNodeWithText("History (1)").assertIsDisplayed()
    compose.onNodeWithText("EAN-13: 4006381333931").assertIsDisplayed()
    assertEquals(1, scanned.size)
  }

  @Test
  fun graphViewSwitchesLayoutsFiltersNodesAndHighlightsShortestPath() {
    val controller =
      GraphViewController(
        initialNodes =
          listOf(
            GraphViewNode("a", "Alpha"),
            GraphViewNode("b", "Beta"),
            GraphViewNode("c", "Gamma"),
          ),
        initialEdges =
          listOf(
            GraphViewEdge("e1", "a", "b"),
            GraphViewEdge("e2", "b", "c"),
          ),
      )
    screen {
      MoleculeGraphView(controller = controller)
    }
    compose.onNodeWithTag("graph-view-canvas").assertIsDisplayed()

    compose.onNodeWithText("Circular").performClick()
    assertEquals(GraphViewLayout.Circular, controller.layout)

    compose.onNodeWithText("Shortest Path").performClick()
    compose.onNodeWithText("Path: a -> b -> c").assertIsDisplayed()

    compose.onNodeWithTag("graph-view-filter").performTextInput("Alp")
    compose.onNodeWithTag("graph-node-chip-a").assertIsDisplayed()
    compose.onNodeWithText("Alpha").assertIsDisplayed()
    compose.onNodeWithText("Beta").assertDoesNotExist()
  }

  @Test
  fun threadTreeSortsCollapsesUpvotesAndSubmitsReply() {
    val controller =
      ThreadTreeController(
        initialComments =
          listOf(
            ThreadComment(
              id = "c1",
              author = "Alice",
              body = "Initial proposal",
              createdAtEpochMs = 1000L,
              score = 5,
              children =
                listOf(
                  ThreadComment(id = "c2", author = "Bob", body = "Follow-up note", createdAtEpochMs = 2000L, score = 2),
                ),
            ),
          ),
      )
    screen {
      MoleculeThreadTree(controller = controller)
    }
    compose.onNodeWithText("Initial proposal").assertIsDisplayed()
    compose.onNodeWithText("Follow-up note").assertIsDisplayed()

    compose.onNodeWithTag("thread-upvote-c1").performClick()
    compose.onNodeWithText("6 points").assertIsDisplayed()

    compose.onNodeWithTag("thread-toggle-c1").performClick()
    compose.onNodeWithText("1 hidden").assertIsDisplayed()
    compose.onNodeWithText("Follow-up note").assertDoesNotExist()

    compose.onNodeWithTag("thread-toggle-c1").performClick()
    compose.onNodeWithText("Follow-up note").assertIsDisplayed()

    compose.onNodeWithTag("thread-reply-c1").performClick()
    compose.onNodeWithTag("thread-reply-input-c1").performTextInput("Nice work!")
    compose.onNodeWithText("Post").performClick()
    compose.onNodeWithText("Nice work!").assertIsDisplayed()

    compose.onNodeWithText("Top").performClick()
    assertEquals(ThreadSortOrder.Top, controller.sortOrder)
  }
}
