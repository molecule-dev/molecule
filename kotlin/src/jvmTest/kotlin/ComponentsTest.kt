package dev.molecule

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals

class ComponentsTest {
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
  fun signupPassesTrimmedIdentityAndUnmodifiedPassword() {
    var submitted = emptyList<String>()
    screen { MoleculeSignupForm { name, email, password -> submitted = listOf(name, email, password) } }
    compose.onNodeWithText("Username").performTextInput(" user ")
    compose.onNodeWithText("Email").performTextInput("user@example.test")
    compose.onNodeWithText("Password").performTextInput(" pass ")
    compose.onNodeWithText("Create account").performClick()
    compose.runOnIdle { assertEquals(listOf("user", "user@example.test", " pass "), submitted) }
  }

  @Test
  fun tableSortsBothDirections() {
    screen { MoleculeTable(listOf("Name"), listOf(listOf("Beta"), listOf("Alpha"))) }

    fun top(label: String) =
      compose
        .onNodeWithText(label)
        .fetchSemanticsNode()
        .boundsInRoot.top
    compose.onNodeWithText("Name").performClick()
    kotlin.test.assertTrue(top("Alpha") < top("Beta"))
    compose.onNodeWithText("Name ↑").performClick()
    kotlin.test.assertTrue(top("Beta") < top("Alpha"))
  }

  @Test
  fun translatedLabelsAndValuesComeFromPackagedResources() {
    val strings = runBlocking { loadStrings("fr") }
    assertEquals("Enregistrer", strings.t("common.save"))
    screen { MoleculeAppHeader(t("common.savedAt", values = mapOf("time" to "12:00"))) }
    compose.onNodeWithText("Saved at 12:00").assertIsDisplayed()
  }

  @Test
  fun editorTabsRetainUserEdits() {
    val editor = CodeEditor()
    editor.openFile(EditorFile("src/first.kt", ""))
    editor.openFile(EditorFile("src/second.kt", ""))
    screen { MoleculeCodeEditor(editor) }
    compose.onNodeWithText("src/second.kt").performTextInput("val result = 5")
    compose.onNodeWithText("first.kt").performClick()
    compose.onNodeWithText("src/first.kt").performTextInput("val initial = 1")
    compose.onNodeWithText("*second.kt").performClick()
    compose.onNodeWithText("val result = 5").assertIsDisplayed()
    compose.runOnIdle { assertEquals("src/second.kt", editor.activeFile) }
  }

  @Test
  fun formatToolbarChangesOnlySelectedText() {
    var value by mutableStateOf(TextFieldValue("Hello world", TextRange(0, 5)))
    screen { MoleculeRichTextEditor(value, { value = it }) }
    compose.onNodeWithText("Bold").performClick()
    compose.runOnIdle { assertEquals("<strong>Hello</strong> world", value.annotatedString.toRichHtml()) }
    compose.onNodeWithText("Clear formatting").performClick()
    compose.runOnIdle { assertEquals("Hello world", value.annotatedString.toRichHtml()) }
  }

  @Test
  fun stepperAcceptsOnlyReachableSelections() {
    val options = StepperOptions(listOf(Step("First", completed = true), Step("Second"), Step("Last")), linear = true)
    val instance = DefaultStepper.createStepper(options)
    screen { MoleculeStepper(options, instance) }
    compose.onNodeWithText("Last").performClick()
    compose.onNodeWithText("First").assertIsSelected()
    compose.onNodeWithText("Second").performClick()
    compose.onNodeWithText("Second").assertIsSelected()
  }

  @Test
  fun modalActionsAndToastDismissal() {
    var confirmed = false
    var dismissed = false
    var visible by mutableStateOf(true)
    screen {
      if (visible) {
        MoleculeModal("Confirm", "Apply", "Cancel", {
          confirmed = true
          visible = false
        }, { visible = false }) {
          androidx.compose.material3.Text("Review the changes")
        }
      } else {
        MoleculeToast("Done", "Close") { dismissed = true }
      }
    }
    compose.onNodeWithText("Review the changes").assertIsDisplayed()
    compose.onNodeWithText("Apply").performClick()
    compose.onNodeWithText("Done").assertIsDisplayed()
    compose.onNodeWithText("Close").performClick()
    compose.runOnIdle { assertEquals(true, confirmed && dismissed) }
  }

  @Test
  fun userMenuFallsBackToEmailAndDispatchesBothActions() {
    val events = mutableListOf<String>()
    val user = Account("1", "person@example.test", "")
    screen {
      MoleculeUserMenu(user, { events.add("settings") }, { events.add("logout") })
    }
    val language = runBlocking { loadStrings("en") }
    compose.onNodeWithText(user.email).performClick()
    compose.onNodeWithText(language.t("settings.title", "Settings")).performClick()
    compose.onNodeWithText(user.email).performClick()
    compose.onNodeWithText(language.t("settings.signOutDevice")).performClick()
    compose.runOnIdle { assertEquals(listOf("settings", "logout"), events) }
  }

  @Test fun breadcrumbOnlyNavigatesToAncestors() {
    val visited = mutableListOf<String>()
    screen {
      MoleculeBreadcrumb(listOf(BreadcrumbItem("Home", "/"), BreadcrumbItem("Library"), BreadcrumbItem("Now", "/now")), separator = {
        androidx.compose.material3.Text("|")
      }) { visited.add(it) }
    }
    compose.onNodeWithText("Home").performClick()
    compose.onNodeWithText("Library").assertHasNoClickAction()
    compose.onNodeWithText("Now").assertIsSelected().assertHasNoClickAction()
    compose.onAllNodesWithText("|").assertCountEquals(2)
    assertEquals(listOf("/"), visited)
  }

  @Test fun checklistReportsProgressAndOnlyTogglesEnabledItems() {
    var checked by mutableStateOf(false)
    val changes = mutableListOf<Pair<String, Boolean>>()
    screen {
      MoleculeChecklist(
        listOf(ChecklistItem("a", "Write", checked, "Draft"), ChecklistItem("b", "Review", true, disabled = true)),
        title = "Release",
      ) { id, next ->
        changes.add(id to next)
        checked = next
      }
    }
    compose.onNodeWithText("1 of 2 complete").assertIsDisplayed()
    compose.onNodeWithText("Review").assertIsNotEnabled()
    compose.onNodeWithText("Draft").assertIsDisplayed()
    compose.onNodeWithText("Write").performClick()
    compose.onNodeWithText("2 of 2 complete").assertIsDisplayed()
    compose.onNodeWithText("Write").performClick()
    assertEquals(listOf("a" to true, "a" to false), changes)
  }

  @Test fun disclosureSupportsControlledStateIndependentActionsAndShowMore() {
    var visible by mutableStateOf(false)
    var requested: Boolean? = null
    var action = false
    screen {
      MoleculeCollapsibleSection("Documents", expanded = visible, onExpandedChange = {
        requested = it
      }, badge = { androidx.compose.material3.Text("4") }, actions = {
        androidx.compose.material3.TextButton({
          action =
            true
        }) { androidx.compose.material3.Text("Edit") }
      }) {
        MoleculeShowMore(listOf("A", "B", "C", "D")) { androidx.compose.material3.Text(it) }
      }
    }
    compose.onNodeWithText("Edit").performClick()
    assertEquals(true, action)
    assertEquals(null, requested)
    compose.onNodeWithText("Documents").performClick()
    assertEquals(true, requested)
    compose.onNodeWithText("A").assertDoesNotExist()
    visible = true
    compose.onNodeWithText("C").assertIsDisplayed()
    compose.onNodeWithText("D").assertDoesNotExist()
    compose.onNodeWithText("Show 1 more").performClick()
    compose.onNodeWithText("D").assertIsDisplayed()
    compose.onNodeWithText("Show less").performClick()
    compose.onNodeWithText("D").assertDoesNotExist()
  }

  @Test fun disclosureRetainsLocalToggle() {
    screen {
      MoleculeCollapsibleSection("Details", defaultExpanded = true) { androidx.compose.material3.Text("Visible") }
    }
    compose.onNodeWithText("Visible").assertIsDisplayed()
    compose.onNodeWithText("Details").performClick()
    compose.onNodeWithText("Visible").assertDoesNotExist()
    compose.onNodeWithText("Details").performClick()
    compose.onNodeWithText("Visible").assertIsDisplayed()
  }

  private class TestClipboard : Clipboard {
    var saved: String? = null
    var deny = false

    override suspend fun write(value: String) {
      check(!deny)
      saved = value
    }

    override suspend fun read() = saved
  }

  @Test fun copyLinkReportsOnlySuccessfulCopiesAndClearsFeedback() {
    val clipboard = TestClipboard()
    var success = 0
    var failures = 0
    val url = "https://example.org/a?x=1&y=2"
    screen {
      MoleculeCopyLinkField(
        url,
        clipboard,
        label = "Share",
        feedbackMs = 5000,
        onCopied = { success++ },
        onFailure = { failures++ },
      )
    }
    compose.onNodeWithText("Share").assertIsDisplayed()
    clipboard.deny = true
    compose.onNodeWithText("Copy").performClick()
    compose.waitForIdle()
    assertEquals(1, failures)
    assertEquals(0, success)
    compose.onNodeWithText("Copied!").assertDoesNotExist()
    clipboard.deny = false
    compose.onNodeWithText("Copy").performClick()
    compose.onNodeWithText("Copied!").assertIsDisplayed()
    assertEquals(url, clipboard.saved)
    assertEquals(1, success)
    compose.mainClock.advanceTimeBy(5100)
    compose.onNodeWithText("Copy").assertIsDisplayed()
  }

  @Test fun codeBlockPreservesTrailingLinesAndCopiesOnlySource() {
    val clipboard = TestClipboard()
    val code = "val a = 1\nval b = 2\n"
    var show by mutableStateOf(true)
    screen { MoleculeCodeBlock(code, clipboard, filename = "sample.kt", language = "Kotlin", showLineNumbers = show, showCopy = show) }
    compose.onNodeWithText("sample.kt").assertIsDisplayed()
    compose.onNodeWithText("Kotlin").assertIsDisplayed()
    compose.onNodeWithText("1\n2\n3").assertIsDisplayed()
    compose.onNodeWithText("Copy").performClick()
    compose.onNodeWithText("Copied!").assertIsDisplayed()
    assertEquals(code, clipboard.saved)
    show = false
    compose.onNodeWithText("1\n2\n3").assertDoesNotExist()
    compose.onNodeWithText("Copied!").assertDoesNotExist()
    compose.onNodeWithText(code).assertIsDisplayed()
  }

  @Test fun commandPaletteSearchNarrowsResultsAndRunsSelectedCommand() {
    var picked = ""
    val group =
      CommandGroup(
        "tools",
        "Tools",
        listOf(
          CommandItem("find", "Find", keywords = listOf("locate")) {
            picked = "find"
            null
          },
          CommandItem("save", "Save") {
            picked = "save"
            null
          },
          CommandItem("locked", "Locked", disabled = true) { error("disabled") },
        ),
      )
    val palette = composeCommandPalette.createPalette(CommandOptions(listOf(group), placeholder = "Search here"))
    palette.open()
    screen { MoleculeCommandPalette(palette) }
    compose.onNodeWithText("Locked").assertIsNotEnabled()
    compose.onNodeWithText("Search here").performTextInput("locate")
    compose.onNodeWithText("Save").assertDoesNotExist()
    compose.onNodeWithText("Find").performClick()
    assertEquals("find", picked)
    compose.runOnIdle { palette.close() }
    compose.onNodeWithText("Find").assertDoesNotExist()
  }

  @Test fun dismissibleAnnouncementsSupportControlledAndLocalVisibility() {
    var dismissed = 0
    var clicked = false
    var controlled by mutableStateOf<Boolean?>(true)
    screen {
      MoleculeAnnouncementBar(
        "Saved",
        visible = controlled,
        action =
          MenuAction("review", "Review") {
            clicked = true
          },
        onDismiss = { dismissed++ },
      )
    }
    compose.onNodeWithText("Review").performClick()
    assertEquals(true, clicked)
    compose.onNodeWithText("Dismiss").performClick()
    compose.onNodeWithText("Saved").assertIsDisplayed()
    controlled = null
    compose.onNodeWithText("Dismiss").performClick()
    compose.onNodeWithText("Saved").assertDoesNotExist()
    assertEquals(2, dismissed)
  }

  @Test fun actionMenuRespectsDisabledAndClosesAfterSelection() {
    val selected = mutableListOf<String>()
    screen {
      MoleculeActionMenu(
        listOf(
          MenuAction("disabled", "Locked", disabled = true) { error("disabled") },
          MenuAction("delete", "Remove", destructive = true, divider = true) { selected.add("delete") },
        ),
      )
    }
    compose.onNodeWithText("Actions").performClick()
    compose.onNodeWithText("Locked").assertIsNotEnabled()
    compose.onNodeWithText("Remove").performClick()
    compose.onNodeWithText("Remove").assertDoesNotExist()
    assertEquals(listOf("delete"), selected)
  }

  @Test fun confirmationRequiresExplicitDismissalAndBlocksDuplicateActions() {
    var open by mutableStateOf(false)
    var loading by mutableStateOf(false)
    var confirmed = 0
    screen {
      MoleculeDangerZoneSection("Account", "This is permanent", "Erase", { open = true }, loading = loading)
      MoleculeConfirmDialog(open, "Are you sure?", "No undo", {
        confirmed++
        loading = true
      }, { open = false }, loading = loading)
    }
    compose.onNodeWithText("Confirm").assertDoesNotExist()
    compose.onNodeWithText("Erase").performClick()
    compose.onNodeWithText("Confirm").performClick()
    compose.onNodeWithText("Confirm").assertIsNotEnabled()
    compose.onNodeWithText("Cancel").assertIsNotEnabled()
    assertEquals(1, confirmed)
    loading = false
    compose.onNodeWithText("Cancel").performClick()
    compose.onNodeWithText("Confirm").assertDoesNotExist()
  }

  @Test fun settingsBarShowsSaveTimeAndBlocksReentry() {
    var saving by mutableStateOf(false)
    var cancelled = false
    screen {
      MoleculeSettingsActionsBar({
        saving = true
      }, onCancel = { cancelled = true }, loading = saving, savedAt = 0, now = 180000, failure = "Network unavailable")
    }
    compose.onNodeWithText("Saved 3m ago").assertIsDisplayed()
    compose.onNodeWithText("Network unavailable").assertIsDisplayed()
    compose.onNodeWithText("Cancel").performClick()
    assertEquals(true, cancelled)
    compose.onNodeWithText("Save changes").performClick()
    compose.onNodeWithText("Cancel").assertIsNotEnabled()
    compose.onNodeWithText("Saving…").assertIsNotEnabled()
  }

  @Test fun passwordMeterReportsScoreWithoutExposingThePassword() {
    val scores = mutableListOf<Int>()
    var password by mutableStateOf("")
    screen { MoleculePasswordStrengthMeter(password, showChecklist = true) { scores.add(it) } }
    compose.onNodeWithText("Very weak").assertIsDisplayed()
    compose.onNodeWithText("At least 12 characters").assertIsDisplayed()
    password = "Qv9!Xk8*Zm2?R"
    compose.onNodeWithText("Strong").assertIsDisplayed()
    compose.onNodeWithText(password).assertDoesNotExist()
    assertEquals(listOf(0, 4), scores)
  }

  @Test fun flagSwitchIdentifiesTheEnvironmentAndReportsRollout() {
    val updates = mutableListOf<Triple<String, String, Boolean>>()
    val flag =
      FlagDefinition(
        "search",
        "Search",
        FlagType.Percentage,
        listOf(FlagEnvironment("dev", "Development", true, 75), FlagEnvironment("prod", "Production", false)),
      )
    screen { MoleculeFeatureFlagRow(flag) { key, id, value -> updates.add(Triple(key, id, value)) } }
    compose.onNodeWithText("Percentage").assertIsDisplayed()
    compose.onNodeWithText("75%").assertIsDisplayed()
    compose.onNodeWithContentDescription("search in prod").performClick()
    compose.onNodeWithContentDescription("search in dev").performClick()
    assertEquals(listOf(Triple("search", "prod", true), Triple("search", "dev", false)), updates)
  }

  @Test fun sliderRoundsWithinBoundsAndResetsToZeroOrMinimum() {
    assertEquals(0.3, clampStep(0.29, -1.0, 1.0, 0.1))
    assertEquals(-1.0, clampStep(Double.NaN, -1.0, 1.0, 1.0))
    assertEquals(10.0, clampStep(30.0, 1.0, 10.0, 1.0))
    val changes = mutableListOf<Double>()
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeAdjustmentSlider("Gain", -2.0, unit = "dB") { changes.add(it) }
        MoleculeAdjustmentSlider("Level", 10.0, min = 3.0, bipolar = false, format = { "Level $it" }) { changes.add(it) }
      }
    }
    compose.onNodeWithText("-2dB").assertIsDisplayed()
    compose.onNodeWithText("Level 10.0").assertIsDisplayed()
    compose.onNodeWithText("Reset Gain").performClick()
    compose.onNodeWithText("Reset Level").performClick()
    assertEquals(listOf(0.0, 3.0), changes)
  }

  @Test fun dividersPlaceLabelsAtBothEdgesAndCenter() {
    screen {
      androidx.compose.foundation.layout.Column {
        for (align in DividerLabel.entries) MoleculeSectionDivider(align = align) { androidx.compose.material3.Text(align.name) }
        MoleculeSectionDivider()
      }
    }

    fun left(label: String) =
      compose
        .onNodeWithText(label)
        .fetchSemanticsNode()
        .boundsInRoot.left
    assertEquals(true, left("Start") < left("Center"))
    assertEquals(true, left("Center") < left("End"))
  }
}
