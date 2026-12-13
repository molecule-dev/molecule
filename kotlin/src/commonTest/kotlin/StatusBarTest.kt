package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class StatusBarTest {
  private class FakeStatusBarProvider : StatusBarProvider {
    var visible = true
    var backgroundColor = "#000000"
    var style = StatusBarStyle.Default
    var overlaysWebView = false
    var height = 24
    val configured = mutableListOf<StatusBarConfig>()

    override suspend fun setBackgroundColor(color: String) {
      backgroundColor = color
    }

    override suspend fun setStyle(style: StatusBarStyle) {
      this.style = style
    }

    override suspend fun show(animation: StatusBarAnimation?) {
      visible = true
    }

    override suspend fun hide(animation: StatusBarAnimation?) {
      visible = false
    }

    override suspend fun setOverlaysWebView(overlay: Boolean) {
      overlaysWebView = overlay
    }

    override suspend fun getState(): StatusBarState = StatusBarState(visible, backgroundColor, style, overlaysWebView, height)

    override suspend fun getHeight(): Int = height

    override suspend fun configure(config: StatusBarConfig) {
      configured.add(config)
      config.backgroundColor?.let { backgroundColor = it }
      config.style?.let { style = it }
      config.visible?.let { visible = it }
      config.overlaysWebView?.let { overlaysWebView = it }
    }

    override suspend fun getCapabilities(): StatusBarCapabilities =
      StatusBarCapabilities(
        supported = true,
        canSetBackgroundColor = true,
        canSetStyle = true,
        canSetVisibility = true,
        canSetOverlay = true,
        supportsAnimation = true,
      )
  }

  @Test
  fun isLightHexColorComputesRelativeLuminanceCorrectly() {
    assertTrue(isLightHexColor("#ffffff"))
    assertTrue(isLightHexColor("ffffff"))
    assertTrue(isLightHexColor("#ffff00"))
    assertTrue(isLightHexColor("#00ff00"))
    assertFalse(isLightHexColor("#000000"))
    assertFalse(isLightHexColor("#ff0000"))
    assertFalse(isLightHexColor("#0000ff"))
    assertFalse(isLightHexColor("#1a1a2e"))
    assertFalse(isLightHexColor("bad"))
  }

  @Test
  fun statusBarPresetsAndThemeAndMatchColorHelpers() =
    runTest {
      val registry = Registry()
      val fake = FakeStatusBarProvider()
      registry.bond(statusBarKey, fake)
      val provider = registry.getProvider(statusBarKey)

      applyStatusBarPreset(provider, StatusBarPresetName.Light)
      assertEquals("#ffffff", provider.getState().backgroundColor)
      assertEquals(StatusBarStyle.Dark, provider.getState().style)
      assertTrue(provider.getState().visible)
      assertFalse(provider.getState().overlaysWebView)

      applyStatusBarPreset(provider, StatusBarPresetName.Dark)
      assertEquals("#000000", provider.getState().backgroundColor)
      assertEquals(StatusBarStyle.Light, provider.getState().style)

      applyStatusBarPreset(provider, StatusBarPresetName.Transparent)
      assertEquals("#00000000", provider.getState().backgroundColor)
      assertTrue(provider.getState().overlaysWebView)

      applyStatusBarPreset(provider, StatusBarPresetName.Hidden)
      assertFalse(provider.getState().visible)

      setLightStatusBarTheme(provider, "#f5f5f5")
      assertEquals("#f5f5f5", fake.backgroundColor)
      assertEquals(StatusBarStyle.Dark, fake.style)

      setDarkStatusBarTheme(provider, "#111111")
      assertEquals("#111111", fake.backgroundColor)
      assertEquals(StatusBarStyle.Light, fake.style)

      matchStatusBarColor(provider, "#eeeeee")
      assertEquals(StatusBarStyle.Dark, fake.style)
      matchStatusBarColor(provider, "#102030")
      assertEquals(StatusBarStyle.Light, fake.style)

      assertEquals("env(safe-area-inset-top, 0px)", SAFE_AREA_INSET_TOP)
      assertEquals(24, provider.getHeight())
      assertTrue(provider.getCapabilities().supported)
    }
}
