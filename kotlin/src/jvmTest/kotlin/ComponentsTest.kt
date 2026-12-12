package dev.molecule

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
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
}
