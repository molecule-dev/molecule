package dev.molecule

import android.app.Activity
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Surface

class AndroidOrientation(
  private val activity: Activity,
) : ObservableOrientation() {
  private val manager = activity.getSystemService(DisplayManager::class.java)

  @Suppress("DEPRECATION")
  private val display get() = if (Build.VERSION.SDK_INT >= 30) requireNotNull(activity.display) else activity.windowManager.defaultDisplay
  private val orientations =
    mapOf(
      ScreenLock.Any to ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR,
      ScreenLock.Natural to ActivityInfo.SCREEN_ORIENTATION_NOSENSOR,
      ScreenLock.Portrait to ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT,
      ScreenLock.Landscape to ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE,
      ScreenLock.PortraitPrimary to ActivityInfo.SCREEN_ORIENTATION_PORTRAIT,
      ScreenLock.PortraitSecondary to ActivityInfo.SCREEN_ORIENTATION_REVERSE_PORTRAIT,
      ScreenLock.LandscapePrimary to ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE,
      ScreenLock.LandscapeSecondary to ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE,
    )
  override val capabilities get() = OrientationSupport(true, orientations.keys, true)
  override val dimensions get() =
    activity.resources.displayMetrics.let {
      ScreenSize(
        it.widthPixels,
        it.heightPixels,
        it.density.toDouble(),
      )
    }

  override val position: ScreenPosition get() {
    val degrees =
      when (display.rotation) {
        Surface.ROTATION_90 -> 90
        Surface.ROTATION_180 -> 180
        Surface.ROTATION_270 -> 270
        else -> 0
      }
    val portrait = activity.resources.configuration.orientation == Configuration.ORIENTATION_PORTRAIT
    val natural = portrait == (degrees % 180 == 0)
    val orientation = orientations.entries.firstOrNull { it.value == activity.requestedOrientation }?.key
    return ScreenPosition(ScreenLock.fromAngle(degrees, natural), degrees, orientation)
  }

  override suspend fun lock(type: ScreenLock) {
    activity.requestedOrientation = requireNotNull(orientations[type])
  }

  override suspend fun unlock() {
    activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
  }

  override fun observe(changed: () -> Unit): () -> Unit {
    val id = display.displayId
    val listener =
      object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) = Unit

        override fun onDisplayRemoved(displayId: Int) = Unit

        override fun onDisplayChanged(displayId: Int) {
          if (displayId == id && !activity.isDestroyed) changed()
        }
      }
    manager.registerDisplayListener(listener, Handler(Looper.getMainLooper()))
    return { manager.unregisterDisplayListener(listener) }
  }
}
