package dev.molecule

import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class KeyboardTest {
  private class FakeKeyboardProvider : KeyboardProvider {
    var visible = false
    var height = 0
    var screenHeight = 844
    var lastResizeMode: KeyboardResizeMode? = null
    var lastStyle: KeyboardStyle? = null
    var lastAccessoryBar: AccessoryBarOptions? = null
    var lastScroll: KeyboardScrollOptions? = null
    var hideThrows: Exception? = null
    var hideCalls = 0
    private val showListeners = mutableListOf<(KeyboardShowEvent) -> Unit>()
    private val hideListeners = mutableListOf<(KeyboardHideEvent) -> Unit>()
    private val heightListeners = mutableListOf<(Int) -> Unit>()

    override suspend fun show() {
      visible = true
    }

    override suspend fun hide() {
      hideCalls++
      hideThrows?.let { throw it }
      visible = false
      height = 0
    }

    override suspend fun toggle() {
      if (visible) hide() else show()
    }

    override suspend fun getState(): KeyboardState = KeyboardState(visible, height, screenHeight)

    override suspend fun isVisible(): Boolean = visible

    override suspend fun setResizeMode(mode: KeyboardResizeMode) {
      lastResizeMode = mode
    }

    override suspend fun setStyle(style: KeyboardStyle) {
      lastStyle = style
    }

    override suspend fun setAccessoryBar(options: AccessoryBarOptions) {
      lastAccessoryBar = options
    }

    override suspend fun setScroll(options: KeyboardScrollOptions) {
      lastScroll = options
    }

    override fun onShow(callback: (KeyboardShowEvent) -> Unit): () -> Unit {
      showListeners.add(callback)
      return { showListeners.remove(callback) }
    }

    override fun onHide(callback: (KeyboardHideEvent) -> Unit): () -> Unit {
      hideListeners.add(callback)
      return { hideListeners.remove(callback) }
    }

    override fun onHeightChange(callback: (Int) -> Unit): () -> Unit {
      heightListeners.add(callback)
      return { heightListeners.remove(callback) }
    }

    override suspend fun getCapabilities(): KeyboardCapabilities =
      KeyboardCapabilities(
        supported = true,
        canShowHide = true,
        canSetResizeMode = true,
        canSetStyle = true,
        canControlAccessoryBar = true,
        canControlScroll = true,
      )

    fun emitShow(
      keyboardHeight: Int,
      duration: Int? = 250,
    ) {
      visible = true
      height = keyboardHeight
      val event = KeyboardShowEvent(keyboardHeight = keyboardHeight, animationDuration = duration)
      showListeners.toList().forEach { it(event) }
      heightListeners.toList().forEach { it(keyboardHeight) }
    }

    fun emitHide(duration: Int? = 200) {
      visible = false
      height = 0
      val event = KeyboardHideEvent(animationDuration = duration)
      hideListeners.toList().forEach { it(event) }
      heightListeners.toList().forEach { it(0) }
    }
  }

  @Test
  fun keyboardProviderRegistryBindingAndStateOperations() =
    runTest {
      val registry = Registry()
      assertFalse(registry.hasKeyboardProvider())
      assertFailsWith<IllegalStateException> { registry.keyboard() }

      val fake = FakeKeyboardProvider()
      registry.bond(nativeKeyboardKey, fake)
      assertTrue(registry.hasKeyboardProvider())

      val kb = registry.keyboard()
      assertFalse(kb.isVisible())
      kb.show()
      assertTrue(kb.isVisible())
      kb.toggle()
      assertFalse(kb.isVisible())
      kb.toggle()
      assertTrue(kb.isVisible())

      kb.setResizeMode(KeyboardResizeMode.Ionic)
      kb.setStyle(KeyboardStyle.Dark)
      kb.setAccessoryBar(AccessoryBarOptions(visible = false))
      kb.setScroll(KeyboardScrollOptions(enabled = true, padding = 12))
      assertEquals(KeyboardResizeMode.Ionic, fake.lastResizeMode)
      assertEquals(KeyboardStyle.Dark, fake.lastStyle)
      assertEquals(AccessoryBarOptions(visible = false), fake.lastAccessoryBar)
      assertEquals(KeyboardScrollOptions(enabled = true, padding = 12), fake.lastScroll)

      val heights = mutableListOf<Int>()
      val unsubHeight = kb.onHeightChange { heights.add(it) }
      fake.emitShow(310)
      assertEquals(KeyboardState(isVisible = true, height = 310, screenHeight = 844), kb.getState())
      fake.emitHide()
      unsubHeight()
      fake.emitShow(280)
      assertEquals(listOf(310, 0), heights)
      assertTrue(kb.getCapabilities().supported)
    }

  @Test
  fun keyboardAwareInsetControllerSavesRestoresOnShowHideAndDisable() {
    val registry = Registry()
    val fake = FakeKeyboardProvider()
    val insets =
      mutableMapOf(
        KeyboardInsetProperty.PaddingBottom to "16px",
        KeyboardInsetProperty.MarginBottom to "8px",
      )
    val target =
      object : KeyboardInsetTarget {
        override fun readInset(property: KeyboardInsetProperty): String = insets[property].orEmpty()

        override fun writeInset(
          property: KeyboardInsetProperty,
          value: String,
        ) {
          insets[property] = value
        }
      }

    // Without bonded provider, enable/disable cleanly saves and restores original inset.
    val unbondedController = KeyboardAwareInsetController(registry)
    unbondedController.enable(target)
    unbondedController.disable()
    assertEquals("16px", insets[KeyboardInsetProperty.PaddingBottom])

    registry.bond(nativeKeyboardKey, fake)
    val paddingController = KeyboardAwareInsetController(registry, KeyboardInsetProperty.PaddingBottom)
    paddingController.enable(target)
    fake.emitShow(320)
    assertEquals("320px", insets[KeyboardInsetProperty.PaddingBottom])
    fake.emitHide()
    assertEquals("16px", insets[KeyboardInsetProperty.PaddingBottom])

    // Disable while keyboard is still open must restore original inset and stop listening.
    fake.emitShow(300)
    assertEquals("300px", insets[KeyboardInsetProperty.PaddingBottom])
    paddingController.disable()
    assertEquals("16px", insets[KeyboardInsetProperty.PaddingBottom])
    fake.emitShow(400)
    assertEquals("16px", insets[KeyboardInsetProperty.PaddingBottom])

    val marginController = KeyboardAwareInsetController(registry, KeyboardInsetProperty.MarginBottom)
    marginController.enable(target)
    fake.emitShow(250)
    assertEquals("250px", insets[KeyboardInsetProperty.MarginBottom])
    marginController.disable()
    assertEquals("8px", insets[KeyboardInsetProperty.MarginBottom])
  }

  @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
  @Test
  fun hideKeyboardOnOutsideClickIgnoresInputsAndSwallowsProviderFailure() =
    runTest {
      val registry = Registry()
      val fake = FakeKeyboardProvider()
      registry.bond(nativeKeyboardKey, fake)

      hideKeyboardOnOutsideClick(registry, isInputTarget = true, scope = this)
      advanceUntilIdle()
      assertEquals(0, fake.hideCalls)

      hideKeyboardOnOutsideClick(registry, isInputTarget = false, scope = this)
      advanceUntilIdle()
      assertEquals(1, fake.hideCalls)

      val errors = mutableListOf<String>()
      fake.hideThrows = IllegalStateException("dismiss failed")
      hideKeyboardOnOutsideClick(registry, isInputTarget = false, scope = this) { err ->
        errors.add(err.message.orEmpty())
      }
      advanceUntilIdle()
      assertEquals(listOf("dismiss failed"), errors)
    }
}
