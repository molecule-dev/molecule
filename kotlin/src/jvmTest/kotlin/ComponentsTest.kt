package dev.molecule

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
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
}
