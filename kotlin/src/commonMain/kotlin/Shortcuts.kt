package dev.molecule

import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.Key as ComposeKey

data class ShortcutChord(
  val key: ComposeKey,
  val ctrl: Boolean = false,
  val alt: Boolean = false,
  val shift: Boolean = false,
  val meta: Boolean = false,
)

data class Shortcut(
  val keys: ShortcutChord,
  val description: String? = null,
  val scope: String = "all",
  val preventDefault: Boolean = true,
  val handler: (KeyEvent) -> Unit,
)

data class RegisteredShortcut(
  val keys: ShortcutChord,
  val description: String?,
  val scope: String,
  val enabled: Boolean,
)

interface KeyboardShortcutsProvider {
  val name: String

  fun register(shortcut: Shortcut): () -> Unit

  fun registerMany(shortcuts: List<Shortcut>): () -> Unit

  fun unregister(keys: ShortcutChord)

  fun unregisterAll()

  fun getAll(): List<RegisteredShortcut>

  fun isPressed(key: ComposeKey): Boolean

  fun enable()

  fun disable()

  fun releaseKeys()

  fun dispatch(
    event: KeyEvent,
    scope: String = "all",
    editable: Boolean = false,
  ): Boolean
}

val keyboardKey = Key<KeyboardShortcutsProvider>("keyboard-shortcuts")

class ComposeShortcuts : KeyboardShortcutsProvider {
  override val name = "compose"

  private class Binding(
    val shortcut: Shortcut,
  )

  private val stacks = mutableMapOf<ShortcutChord, MutableList<Binding>>()
  private val pressed = mutableSetOf<ComposeKey>()
  private var enabled = true

  override fun register(shortcut: Shortcut): () -> Unit {
    val stack = stacks.getOrPut(shortcut.keys) { mutableListOf() }
    val binding = Binding(shortcut)
    stack.add(binding)
    return {
      if (stack.remove(binding) && stack.isEmpty() && stacks[shortcut.keys] === stack) stacks.remove(shortcut.keys)
    }
  }

  override fun registerMany(shortcuts: List<Shortcut>): () -> Unit {
    val cleanup = shortcuts.map(::register)
    return { cleanup.asReversed().forEach { it() } }
  }

  override fun unregister(keys: ShortcutChord) {
    stacks.remove(keys)
  }

  override fun unregisterAll() {
    stacks.clear()
  }

  override fun getAll() =
    stacks.values.map { stack ->
      val top = stack.last().shortcut
      RegisteredShortcut(top.keys, top.description, top.scope, enabled)
    }

  override fun isPressed(key: ComposeKey) = key in pressed

  override fun enable() {
    enabled = true
  }

  override fun disable() {
    enabled = false
  }

  override fun releaseKeys() {
    pressed.clear()
  }

  override fun dispatch(
    event: KeyEvent,
    scope: String,
    editable: Boolean,
  ): Boolean {
    when (event.type) {
      KeyEventType.KeyUp -> {
        pressed.remove(event.key)
        return false
      }
      KeyEventType.KeyDown -> pressed.add(event.key)
      else -> return false
    }
    if (!enabled || editable) return false
    val chord = ShortcutChord(event.key, event.isCtrlPressed, event.isAltPressed, event.isShiftPressed, event.isMetaPressed)
    val shortcut = stacks[chord]?.last()?.shortcut ?: return false
    if (shortcut.scope != "all" && shortcut.scope != scope) return false
    shortcut.handler(event)
    return shortcut.preventDefault
  }
}

fun Modifier.moleculeShortcuts(
  provider: KeyboardShortcutsProvider,
  scope: String = "all",
  editable: Boolean = false,
): Modifier = onPreviewKeyEvent { provider.dispatch(it, scope, editable) }
