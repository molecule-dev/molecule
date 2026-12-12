package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertRangeInfoEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test

class IndicatorsTest {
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
        MaterialTheme { Column { content() } }
      }
    }
  }

  @Test
  fun trendsPreserveSignDirectionAndCustomAccessibleLabel() {
    screen {
      MoleculeTrendChip(2.5)
      MoleculeTrendChip(-3.0)
      MoleculeTrendChip(0.0)
      MoleculeTrendChip(-5.0, Trend.Up, "Net ", " kg", true, "Gain")
    }
    listOf("▲ 2.5%", "▼ 3%", "– 0%", "Net ▲ 5 kg").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
    compose.onNodeWithContentDescription("Gain").assertIsDisplayed()
  }

  @Test
  fun notificationsHideNonPositiveCountsAndAnnounceUncappedCount() {
    screen {
      MoleculeNotificationBadge(0)
      MoleculeNotificationBadge(-1)
      MoleculeNotificationBadge(0, hideOnZero = false)
      MoleculeNotificationBadge(100)
      MoleculeNotificationBadge(12, max = 9)
      MoleculeNotificationWrapper(99) { Text("Messages") }
    }
    listOf("0", "99+", "9+", "99", "Messages").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
    compose.onNodeWithText("-1").assertDoesNotExist()
    compose.onNodeWithContentDescription("100").assertIsDisplayed()
  }

  @Test
  fun statusSupportsIconsAndUppercaseAlongsidePlainPills() {
    screen {
      MoleculeStatusBadge("ready", Tone.Success, true) { Text("Icon") }
      MoleculeStatusBadge("pending")
      MoleculeStatusPill("confirmed", Tone.Info)
      MoleculeStatusPill("cancelled", Tone.Error, false)
    }
    listOf("READY", "Icon", "pending", "confirmed", "cancelled").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
  }

  @Test
  fun progressClampsAndReportsAccessibleRange() {
    screen {
      MoleculeProgressBar(9f, max = 0f)
      MoleculeProgressBar(120f, label = "Done")
      MoleculeProgressCard("Inbox", 1f, 4f, "Read", "1/4") { Text("Details") }
    }

    fun fraction(
      label: String,
      expected: Float,
    ) {
      compose.onNodeWithContentDescription(label).assertRangeInfoEquals(ProgressBarRangeInfo(expected, 0f..1f))
    }
    fraction("Progress", 0f)
    fraction("Done", 1f)
    fraction("Inbox", 0.25f)
    listOf("Read", "1/4", "Details").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
  }

  @Test
  fun presenceUsesTranslatedStatusAndOverride() {
    screen {
      Presence.entries.forEach { MoleculePresenceDot(it) }
      MoleculePresenceDot(Presence.Away, label = "In transit")
      MoleculeAvatarWithPresence { Text("Profile") }
    }
    listOf("online", "away", "busy", "offline").forEach {
      compose.onNodeWithContentDescription("Presence: $it").assertIsDisplayed()
    }
    compose.onNodeWithContentDescription("In transit").assertIsDisplayed()
    compose.onNodeWithText("Profile").assertIsDisplayed()
  }
}
