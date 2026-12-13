package dev.molecule

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertRangeInfoEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals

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
    compose.onNodeWithContentDescription("▼ 3%").assertIsDisplayed()
    compose.onNodeWithContentDescription("– 0%").assertIsDisplayed()
    assertEquals(Tone.Success, Trend.Up.tone)
    assertEquals(Tone.Error, Trend.Down.tone)
    assertEquals(Tone.Neutral, Trend.Flat.tone)
  }

  @Test
  fun notificationsHideNonPositiveCountsAndAnnounceUncappedCount() {
    screen {
      Box {
        MoleculeCornerDot(modifier = Modifier.testTag("visible"))
        MoleculeCornerDot(false, modifier = Modifier.testTag("hidden"))
      }
      MoleculeNotificationBadge(0)
      MoleculeNotificationBadge(-1)
      MoleculeNotificationBadge(0, hideOnZero = false)
      MoleculeNotificationBadge(100)
      MoleculeNotificationBadge(12, max = 9)
      MoleculeNotificationWrapper(99) { Text("Messages") }
    }
    listOf("0", "99+", "9+", "99", "Messages").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
    compose.onNodeWithTag("visible").assertIsDisplayed()
    compose.onNodeWithTag("hidden").assertDoesNotExist()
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
    assertEquals(
      "Read, 1/4",
      compose.onNodeWithContentDescription("Inbox").fetchSemanticsNode().config[SemanticsProperties.StateDescription],
    )
    listOf("Read", "1/4", "Details").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
  }

  @Test
  fun presenceUsesTranslatedStatusAndOverride() {
    screen {
      Presence.entries.forEach { MoleculePresenceDot(it) }
      MoleculePresenceDot(Presence.Away, label = "In transit")
      MoleculeAvatarWithPresence { Text("Profile") }
      MoleculeAvatarWithPresence(Presence.Online) { Text("Active") }
    }
    compose.onAllNodesWithContentDescription("Presence: online").assertCountEquals(2)
    listOf("away", "busy", "offline").forEach {
      compose.onNodeWithContentDescription("Presence: $it").assertIsDisplayed()
    }
    compose.onNodeWithContentDescription("In transit").assertIsDisplayed()
    compose.onNodeWithText("Profile").assertIsDisplayed()
  }

  @Test
  fun sparklineGeometryAndVariants() {
    assertEquals(listOf(Offset(0f, 20f), Offset(10f, 10f), Offset(20f, 0f)), sparkPoints(listOf(-1f, 0f, 1f), 20f, 20f))
    assertEquals(listOf(Offset(0f, 10f)), sparkPoints(listOf(4f), 20f, 10f))
    screen {
      MoleculeSparkline(emptyList(), label = "empty")
      MoleculeSparkline(listOf(0f, 1f))
      MoleculeSparkline(listOf(-2f, -1f, 0f), variant = SparkVariant.Bar, label = "bars")
      MoleculeSparkline(listOf(1f, 1f), variant = SparkVariant.Dot, label = "dots")
    }
    compose.onNodeWithContentDescription("empty").assertDoesNotExist()
    listOf("bars", "dots", "Trend sparkline").forEach { compose.onNodeWithContentDescription(it).assertIsDisplayed() }
  }

  @Test
  fun ringRatiosAndLabels() {
    screen {
      val color = MaterialTheme.colorScheme.primary
      val rings = listOf(ProgressRing(2f, 4f, color, "Sales"), ProgressRing(-1f, 0f, color), ProgressRing(8f, 1f, color))
      assertEquals(listOf(0.5f, 0f, 1f), rings.map { it.fraction })
      MoleculeProgressRings(rings, diameter = 64.dp, strokeWidth = 12.dp, gap = 4.dp)
    }
    listOf("Progress rings (3 rings)", "Sales", "Ring 2").forEach { compose.onNodeWithContentDescription(it).assertIsDisplayed() }
    compose.onNodeWithContentDescription("Ring 3").assertDoesNotExist()
  }

  @Test
  fun ratingActionsAndAccessibleSelection() {
    var change = 0
    var reviews = 0
    screen {
      MoleculeRatingDisplay(2.5f, reviewCount = 7, onReviewsClick = { reviews++ }, onChange = { change = it })
      MoleculeRatingDisplay(1f, max = 3, reviewCount = 0)
    }
    compose.onNodeWithContentDescription("Rating: 2.5 of 5").assertIsDisplayed()
    compose.onNodeWithContentDescription("Rating: 1 of 3").assertIsDisplayed()
    compose.onNodeWithContentDescription("Rate 3 of 5").assertIsSelected()
    compose.onNodeWithContentDescription("Rate 4 of 5").assertIsNotSelected().performClick()
    compose.onNodeWithText("(7)").performClick()
    compose.onNodeWithText("(0)").assertIsDisplayed()
    assertEquals(4, change)
    assertEquals(1, reviews)
  }
}
