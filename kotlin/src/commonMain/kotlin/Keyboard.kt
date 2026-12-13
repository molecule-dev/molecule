package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

data class KeyboardState(
  val isVisible: Boolean,
  val height: Int,
  val screenHeight: Int,
)

data class KeyboardShowEvent(
  val keyboardHeight: Int,
  val animationDuration: Int? = null,
  val animationCurve: String? = null,
)

data class KeyboardHideEvent(
  val animationDuration: Int? = null,
  val animationCurve: String? = null,
)

enum class KeyboardResizeMode(
  val wire: String,
) {
  Body("body"),
  Native("native"),
  Ionic("ionic"),
  None("none"),
}

enum class KeyboardStyle(
  val wire: String,
) {
  Dark("dark"),
  Light("light"),
  Default("default"),
}

data class AccessoryBarOptions(
  val visible: Boolean,
)

data class KeyboardScrollOptions(
  val enabled: Boolean,
  val padding: Int? = null,
)

data class KeyboardCapabilities(
  val supported: Boolean,
  val canShowHide: Boolean,
  val canSetResizeMode: Boolean,
  val canSetStyle: Boolean,
  val canControlAccessoryBar: Boolean,
  val canControlScroll: Boolean,
)

interface KeyboardProvider {
  suspend fun show()

  suspend fun hide()

  suspend fun toggle()

  suspend fun getState(): KeyboardState

  suspend fun isVisible(): Boolean

  suspend fun setResizeMode(mode: KeyboardResizeMode)

  suspend fun setStyle(style: KeyboardStyle)

  suspend fun setAccessoryBar(options: AccessoryBarOptions)

  suspend fun setScroll(options: KeyboardScrollOptions)

  fun onShow(callback: (KeyboardShowEvent) -> Unit): () -> Unit

  fun onHide(callback: (KeyboardHideEvent) -> Unit): () -> Unit

  fun onHeightChange(callback: (Int) -> Unit): () -> Unit = {}

  suspend fun getCapabilities(): KeyboardCapabilities
}

/** Bond key for `@molecule/app-keyboard` (`keyboardKey` is already taken by `Shortcuts.kt`). */
val nativeKeyboardKey = Key<KeyboardProvider>("keyboard")

fun Registry.hasKeyboardProvider(): Boolean = isBonded(nativeKeyboardKey)

fun Registry.keyboard(): KeyboardProvider = getProvider(nativeKeyboardKey)

enum class KeyboardInsetProperty(
  val cssName: String,
) {
  PaddingBottom("paddingBottom"),
  MarginBottom("marginBottom"),
}

interface KeyboardInsetTarget {
  fun readInset(property: KeyboardInsetProperty): String

  fun writeInset(
    property: KeyboardInsetProperty,
    value: String,
  )
}

class KeyboardAwareInsetController(
  private val registry: Registry,
  private val property: KeyboardInsetProperty = KeyboardInsetProperty.PaddingBottom,
) {
  private var unsubscribeShow: (() -> Unit)? = null
  private var unsubscribeHide: (() -> Unit)? = null
  private var target: KeyboardInsetTarget? = null
  private var originalInset: String = ""

  fun enable(element: KeyboardInsetTarget) {
    if (target != null) {
      disable()
    }
    target = element
    originalInset = element.readInset(property)

    val provider = registry.get(nativeKeyboardKey) ?: return
    unsubscribeShow =
      provider.onShow { event ->
        target?.writeInset(property, "${event.keyboardHeight}px")
      }
    unsubscribeHide =
      provider.onHide {
        target?.writeInset(property, originalInset)
      }
  }

  fun disable() {
    unsubscribeShow?.invoke()
    unsubscribeShow = null
    unsubscribeHide?.invoke()
    unsubscribeHide = null
    val activeTarget = target
    if (activeTarget != null) {
      activeTarget.writeInset(property, originalInset)
      target = null
    }
  }
}

fun hideKeyboardOnOutsideClick(
  registry: Registry,
  isInputTarget: Boolean,
  scope: CoroutineScope,
  onError: (Exception) -> Unit = {},
) {
  if (isInputTarget) return
  val provider = registry.get(nativeKeyboardKey) ?: return
  scope.launch {
    try {
      provider.hide()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Exception) {
      onError(error)
    }
  }
}
