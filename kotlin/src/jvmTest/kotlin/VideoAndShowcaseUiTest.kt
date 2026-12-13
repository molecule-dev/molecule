package dev.molecule

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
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

class VideoAndShowcaseUiTest {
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
  fun moleculeVideoPlayerControlsCaptionsQualityRateFullscreenAndPipMatchContract() {
    val manifest =
      """
      #EXTM3U
      #EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
      360p.m3u8
      #EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720
      720p.m3u8
      """.trimIndent()
    val provider = HlsVideoProvider(manifestLoader = { manifest })
    val player =
      provider.createPlayer(
        VideoOptions(sources = listOf(VideoSource("https://cdn.example.com/master.m3u8"))),
      )
    player.updateMediaMetadata(duration = 90.0)

    var playCount = 0
    var pauseCount = 0
    var endedCount = 0
    screen {
      MoleculeVideoPlayer(
        player = player,
        title = "Demo Stream",
        captions = listOf(WebVttCue(0.0, 5.0, "Welcome to Molecule")),
        captionsLang = "en",
        autoPlay = true,
        onPlay = { playCount++ },
        onPause = { pauseCount++ },
        onEnded = { endedCount++ },
      )
    }

    compose.waitForIdle()
    // Autoplay starts playing and forces muted state initially.
    compose.onNodeWithText("Demo Stream").assertIsDisplayed()
    assertTrue(player.isMuted())
    assertTrue(player.getState().playing)
    assertTrue(playCount >= 1)

    // Caption renders inside polite live region and toggles off via Captions button.
    compose
      .onNode(SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Polite))
      .assertIsDisplayed()
    compose.onNodeWithText("Welcome to Molecule").assertIsDisplayed()

    // Pause -> Play toggle.
    compose.onNodeWithText("Pause").performScrollTo().performClick()
    compose.waitForIdle()
    assertFalse(player.getState().playing)
    assertTrue(pauseCount >= 1)
    compose.onNodeWithText("Play").performScrollTo().performClick()
    compose.waitForIdle()
    assertTrue(player.getState().playing)

    // Unmute -> Mute toggle.
    compose.onNodeWithText("Unmute").performScrollTo().performClick()
    compose.waitForIdle()
    assertFalse(player.isMuted())

    // Playback rate selector menu updates player playback rate.
    compose.onNodeWithText("1.0x").performScrollTo().performClick()
    compose.onNodeWithText("1.5x").performClick()
    compose.waitForIdle()
    assertEquals(1.5, player.getPlaybackRate(), 1e-6)

    // HLS quality selector switches from Auto to 720p.
    compose.onNodeWithText("Auto").performScrollTo().performClick()
    compose.onNodeWithText("720p").performClick()
    compose.waitForIdle()
    assertEquals("720p", player.getQuality()?.label)

    // Captions toggle hides active caption overlay.
    compose.onNodeWithText("Captions").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Welcome to Molecule").assertDoesNotExist()

    // Fullscreen & PiP controls toggle player presentation state.
    compose.onNodeWithText("Fullscreen").performScrollTo().performClick()
    compose.waitForIdle()
    assertTrue(player.isFullscreen())

    compose.onNodeWithText("Picture-in-Picture").performScrollTo().performClick()
    compose.waitForIdle()
    assertTrue(player.isPip())

    // Advancing to end fires onEnded.
    compose.runOnIdle { player.advanceTime(90.0) }
    compose.waitForIdle()
    assertEquals(1, endedCount)
  }

  @Test
  fun moleculeUiShowcaseInteractiveGalleryFiltersAndThemePreviewMatchContract() {
    val registry = ShowcaseRegistry()
    registry.registerSection(
      ShowcaseSection(
        id = "custom",
        title = "Custom Widget",
        description = "Registered dynamically",
        content = { Text("Custom Showcase Slot") },
      ),
    )

    var darkMode by mutableStateOf(false)
    screen {
      MoleculeUiShowcase(
        registry = registry,
        darkMode = darkMode,
        onDarkModeChange = { darkMode = it },
      )
    }

    // Buttons interactive counter.
    compose.onNodeWithText("Molecule UI Showcase").assertIsDisplayed()
    compose.onNodeWithText("Primary Button").performScrollTo().performClick()
    compose.onNodeWithText("Button clicks: 1").performScrollTo().assertIsDisplayed()

    // Inputs interactive typing + validation feedback.
    compose.onNodeWithContentDescription("Showcase Sample Input").performScrollTo().performTextInput("Hi")
    compose.onNodeWithText("Enter at least 3 characters").performScrollTo().assertIsDisplayed()
    compose.onNodeWithContentDescription("Showcase Sample Input").performScrollTo().performTextReplacement("Hello")
    compose.onNodeWithText("Input value: Hello").performScrollTo().assertIsDisplayed()

    // Cards, badges, alerts render.
    compose.onNodeWithText("Elevated Card Title").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Success").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Operation completed successfully").performScrollTo().assertIsDisplayed()

    // Progress controls update percentage.
    compose.onNodeWithText("65%").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Increase Progress").performScrollTo().performClick()
    compose.onNodeWithText("75%").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Reset Progress").performScrollTo().performClick()
    compose.onNodeWithText("0%").performScrollTo().assertIsDisplayed()

    // Toggles update switch & checkbox state labels.
    compose.onNodeWithContentDescription("Notifications Toggle").performScrollTo().performClick()
    compose.onNodeWithText("Notifications: Off").performScrollTo().assertIsDisplayed()
    compose.onNodeWithContentDescription("Accept Terms Checkbox").performScrollTo().performClick()
    compose.onNodeWithText("Terms accepted").performScrollTo().assertIsDisplayed()

    // Theme preview dark mode toggle propagates state.
    compose.onNodeWithText("Theme Mode: Light").performScrollTo().assertIsDisplayed()
    compose.onNodeWithContentDescription("Toggle Dark Theme Preview").performScrollTo().performClick()
    compose.waitForIdle()
    assertTrue(darkMode)
    compose.onNodeWithText("Theme Mode: Dark").performScrollTo().assertIsDisplayed()

    // Custom section renders.
    compose.onNodeWithText("Custom Showcase Slot").performScrollTo().assertIsDisplayed()

    // Filtering via section FilterChip shows only the selected section.
    compose.onNodeWithText("Molecule UI Showcase").performScrollTo()
    compose
      .onAllNodesWithText("Buttons")
      .onFirst()
      .performScrollTo()
      .performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Primary Button").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Elevated Card Title").assertDoesNotExist()
  }

  @Test
  fun moleculeLocaleSwitcherDisplaysActiveLocaleAndSwitchesIncludingRtl() {
    val en = LANGUAGE_DEFINITIONS.first { it.code == "en" }
    val fr = LANGUAGE_DEFINITIONS.first { it.code == "fr" }
    val ar = LANGUAGE_DEFINITIONS.first { it.code == "ar" }
    val offered = listOf(en, fr, ar)

    var selectedCode by mutableStateOf("en")
    screen {
      MoleculeLocaleSwitcher(
        locales = offered,
        currentLocale = selectedCode,
        onSelectLocale = { selectedCode = it },
      )
    }

    compose.onNodeWithText(en.name).assertIsDisplayed()
    compose.onNodeWithContentDescription("Select language").performClick()
    compose.onNodeWithText("${ar.name} (ar, RTL)").assertIsDisplayed().performClick()
    compose.waitForIdle()
    assertEquals("ar", selectedCode)
    compose.onNodeWithText(ar.name).assertIsDisplayed()

    compose.onNodeWithContentDescription("Select language").performClick()
    compose.onNodeWithText("${fr.name} (fr)").performClick()
    compose.waitForIdle()
    assertEquals("fr", selectedCode)
    compose.onNodeWithText(fr.name).assertIsDisplayed()
  }
}
