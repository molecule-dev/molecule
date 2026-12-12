package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals

class TableControlsTest {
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
  fun paginationEdgesAndSizeChanges() {
    assertEquals(listOf(1, 2, 3), pageWindow(1, 3))
    assertEquals(listOf(1, null, 4, 5, 6, null, 10), pageWindow(5, 10))
    assertEquals(listOf(1, 2, null, 10), pageWindow(1, 10))
    assertEquals(listOf(1, null, 9, 10), pageWindow(10, 10))
    var page = 1
    var size = 10
    screen {
      MoleculePaginationBar(1, 2, 10, 14, { page = it }, onPageSizeChange = { size = it }, pageSizeOptions = listOf(10, 20))
    }
    compose.onNodeWithText("Showing 1 to 10 of 14 items").assertIsDisplayed()
    compose.onNodeWithText("Previous page").assertIsNotEnabled()
    compose.onNodeWithText("1").assertIsSelected()
    compose.onNodeWithText("Next page").performClick()
    assertEquals(2, page)
    compose.onNodeWithContentDescription("Page size").performClick()
    compose.onNodeWithText("20").performClick()
    assertEquals(20, size)
  }

  @Test
  fun sortPickerReturnsOriginalTypedValues() {
    var value = 12
    screen {
      MoleculeSortPicker(
        value,
        listOf(SortOption(12, "Age"), SortOption(5, "Rank")),
        { value = it },
        description = "Sort players",
        above = true,
      )
    }
    compose.onNodeWithText("Sort by").assertIsDisplayed()
    compose.onNodeWithContentDescription("Sort players").performClick()
    compose.onNodeWithText("Rank").performClick()
    assertEquals(5, value)
  }

  @Test
  fun filterTabsRespectOverridesAndDisabledChoices() {
    var id = ""
    screen {
      MoleculeTabFilter(
        listOf(
          FilterTab("all", "Duplicate"),
          FilterTab("new", "New", 0),
          FilterTab("old", "Archived", disabled = true),
        ),
        "all",
        {
          id = it
        },
        defaultTab = FilterTab("all", "All"),
      )
    }
    compose.onNodeWithText("Duplicate").assertDoesNotExist()
    compose.onNodeWithText("All").assertIsSelected()
    compose.onNodeWithText("Archived").assertIsNotEnabled()
    compose.onNodeWithText("New (0)").performClick()
    assertEquals("new", id)
  }

  @Test
  fun bulkActionsCanRunAndClearOnlyWithASelection() {
    var clicks = 0
    var cleared = false
    screen {
      MoleculeBulkActionToolbar(0, listOf(BulkAction("hide", "Hidden", {})))
      MoleculeBulkActionToolbar(
        2,
        listOf(
          BulkAction("delete", "Remove", {
            clicks++
          }, destructive = true),
          BulkAction("locked", "Locked", {}, disabled = true),
        ),
        onClearSelection = {
          cleared =
            true
        },
      )
    }
    compose.onNodeWithText("Hidden").assertDoesNotExist()
    compose.onNodeWithContentDescription("Bulk actions").assertIsDisplayed()
    compose.onNodeWithText("2 selected").assertIsDisplayed()
    compose.onNodeWithText("Locked").assertIsNotEnabled()
    compose.onNodeWithText("Remove").performClick()
    compose.onNodeWithText("Clear").performClick()
    assertEquals(1, clicks)
    assertEquals(true, cleared)
  }
}
