package dev.molecule

import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import androidx.compose.ui.input.key.Key as ComposeKey

@OptIn(ExperimentalTestApi::class)
class ShortcutsTest {
  @get:Rule val compose = createComposeRule()
  private val shortcuts = ComposeShortcuts()
  private val key = ShortcutChord(ComposeKey.K, ctrl = true)

  @Test fun focusedComposeTargetTracksChordsScopesAndCleanup() {
    val calls = mutableListOf<String>()
    val detach =
      shortcuts.register(
        Shortcut(key, "base") {
          assertTrue(shortcuts.isPressed(ComposeKey.K))
          calls.add("base")
        },
      )
    compose.setContent {
      Box(
        Modifier
          .fillMaxSize()
          .moleculeShortcuts(shortcuts, "editor")
          .testTag("target")
          .focusable(),
      )
    }
    val target = compose.onNodeWithTag("target")
    target.performSemanticsAction(SemanticsActions.RequestFocus)

    fun send() {
      target.performKeyInput {
        keyDown(ComposeKey.CtrlLeft)
        pressKey(ComposeKey.K)
        keyUp(ComposeKey.CtrlLeft)
      }
      compose.waitForIdle()
    }
    target.performKeyInput { pressKey(ComposeKey.K) }
    send()
    assertFalse(shortcuts.isPressed(ComposeKey.K))
    val restore =
      shortcuts.registerMany(
        listOf(
          Shortcut(key, scope = "editor") {
            calls.add("editor")
          },
          Shortcut(ShortcutChord(ComposeKey.Escape)) { calls.add("close") },
        ),
      )
    send()
    shortcuts.disable()
    assertTrue(shortcuts.getAll().none { it.enabled })
    send()
    shortcuts.enable()
    restore()
    restore()
    assertEquals("base", shortcuts.getAll().single().description)
    send()
    val foreign = shortcuts.register(Shortcut(key, scope = "viewer") { calls.add("viewer") })
    send()
    foreign()
    detach()
    send()
    assertEquals(listOf("base", "editor", "base"), calls)
    assertTrue(shortcuts.getAll().isEmpty())
  }

  @Test fun oldDisposersCannotRemoveNewBindings() {
    val dispose = shortcuts.register(Shortcut(key) {})
    shortcuts.unregister(key)
    shortcuts.register(Shortcut(key, "new") {})
    dispose()
    assertEquals("new", shortcuts.getAll().single().description)
    shortcuts.unregisterAll()
    assertTrue(shortcuts.getAll().isEmpty())
  }
}
