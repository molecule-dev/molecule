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
}
