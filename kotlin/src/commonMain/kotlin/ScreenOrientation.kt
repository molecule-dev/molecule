package dev.molecule

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

enum class ScreenLock {
  Any,
  Natural,
  Portrait,
  Landscape,
  PortraitPrimary,
  LandscapePrimary,
  PortraitSecondary,
  LandscapeSecondary,
  ;

  val wire get() = name.replace("Primary", "-primary").replace("Secondary", "-secondary").lowercase()
  val isPortrait get() = name.startsWith("Portrait")
  val isLandscape get() = name.startsWith("Landscape")

  fun matches(orientation: ScreenLock): Boolean =
    when (this) {
      Any, Natural -> true
      Portrait -> orientation.isPortrait
      Landscape -> orientation.isLandscape
      else -> this == orientation
    }

  fun angle(naturalPortrait: Boolean = true): Int {
    require(isPortrait || isLandscape)
    return (if (isPortrait == naturalPortrait) 0 else 90) + (if (name.endsWith("Secondary")) 180 else 0)
  }

  companion object {
    fun fromAngle(
      degrees: Int,
      naturalPortrait: Boolean = true,
    ): ScreenLock {
      val angle = degrees.mod(360)
      return entries.firstOrNull { it.name.endsWith("ary") && it.angle(naturalPortrait) == angle }
        ?: if (naturalPortrait) PortraitPrimary else LandscapePrimary
    }
  }
}

data class ScreenSize(
  val width: Int,
  val height: Int,
  val pixelRatio: Double,
) {
  val isLandscape get() = width > height
  val isPortrait get() = height >= width
}

data class ScreenPosition(
  val type: ScreenLock,
  val angle: Int,
  val lockType: ScreenLock? = null,
) {
  init {
    require(type.isPortrait || type.isLandscape)
  }

  val isLocked get() = lockType != null
}

data class OrientationSupport(
  val supported: Boolean,
  val locks: Set<ScreenLock>,
  val detectsChanges: Boolean,
) {
  val canLock get() = locks.isNotEmpty()
}

interface ScreenOrientationProvider {
  val position: ScreenPosition
  val dimensions: ScreenSize
  val capabilities: OrientationSupport

  suspend fun lock(type: ScreenLock)

  suspend fun unlock()

  suspend fun lockPortrait() = lock(ScreenLock.Portrait)

  suspend fun lockLandscape() = lock(ScreenLock.Landscape)

  suspend fun lockCurrent() = lock(if (position.type.isPortrait) ScreenLock.Portrait else ScreenLock.Landscape)

  fun onChange(listener: (ScreenPosition, ScreenPosition) -> Unit): () -> Unit
}

val orientationKey = Key<ScreenOrientationProvider>("screen-orientation")

suspend fun <T> ScreenOrientationProvider.withOrientation(
  type: ScreenLock,
  block: suspend () -> T,
): T {
  val previous = position.lockType
  try {
    lock(type)
    return block()
  } finally {
    withContext(NonCancellable) {
      if (previous == null) unlock() else lock(previous)
    }
  }
}

abstract class ObservableOrientation : ScreenOrientationProvider {
  protected var requested: ScreenLock? = null

  protected abstract fun observe(changed: () -> Unit): () -> Unit

  override fun onChange(listener: (ScreenPosition, ScreenPosition) -> Unit): () -> Unit {
    var last = position
    var active = true
    val detach =
      observe {
        val current = position
        val previous = last
        last = current
        if (active && (current.angle != previous.angle || current.type != previous.type)) listener(previous, current)
      }
    return {
      if (active) {
        active = false
        detach()
      }
    }
  }
}
