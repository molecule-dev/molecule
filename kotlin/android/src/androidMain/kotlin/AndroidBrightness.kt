package dev.molecule
import android.app.Activity
import android.provider.Settings
import android.view.WindowManager.LayoutParams
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Applies only to this window. Auto means following the system setting. */
class AndroidBrightness(
  private val activity: Activity,
) : BrightnessProvider {
  private val window get() = activity.window
  private val defaults = window.attributes.screenBrightness
  private val keepDefault = window.attributes.flags and LayoutParams.FLAG_KEEP_SCREEN_ON != 0
  private val controller =
    BrightnessController(
      object : BrightnessProvider by this {
        override suspend fun setBrightness(
          value: Float,
          options: BrightnessOptions,
        ) {
          applyValue(value)
        }
      },
    )
  override val capabilities = BrightnessCapabilities(true, true, true, true)

  private fun applyValue(value: Float) {
    window.attributes = window.attributes.apply { screenBrightness = value }
  }

  override suspend fun getState() =
    withContext(Dispatchers.Main.immediate) {
      val value = window.attributes.screenBrightness
      val system =
        Settings.System
          .getInt(activity.contentResolver, Settings.System.SCREEN_BRIGHTNESS, -1)
          .takeIf {
            it >= 0
          }?.let { (it / 255f).coerceIn(0f, 1f) }
      BrightnessState(
        if (value < 0) system ?: 0.5f else value,
        value < 0,
        system,
        window.attributes.flags and LayoutParams.FLAG_KEEP_SCREEN_ON != 0,
      )
    }

  override suspend fun setBrightness(
    value: Float,
    options: BrightnessOptions,
  ) = withContext(Dispatchers.Main.immediate) {
    require(value.isFinite())
    require(!options.persist) { "Window brightness cannot change global settings" }
    controller.stop()
    if (options.animate) controller.animateTo(value, options.animationDuration) else applyValue(value.coerceIn(0f, 1f))
  }

  override suspend fun setAutoBrightness(enabled: Boolean) =
    withContext(Dispatchers.Main.immediate) {
      controller.stop()
      applyValue(if (enabled) LayoutParams.BRIGHTNESS_OVERRIDE_NONE else getBrightness())
    }

  override suspend fun setKeepScreenOn(keepOn: Boolean) =
    withContext(Dispatchers.Main.immediate) {
      if (keepOn) window.addFlags(LayoutParams.FLAG_KEEP_SCREEN_ON) else window.clearFlags(LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

  override suspend fun reset() =
    withContext(Dispatchers.Main.immediate) {
      controller.stop()
      applyValue(defaults)
      setKeepScreenOn(keepDefault)
    }
}
