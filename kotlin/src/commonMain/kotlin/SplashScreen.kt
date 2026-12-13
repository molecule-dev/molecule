@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlin.time.Clock

data class SplashScreenShowOptions(
  val autoHide: Boolean? = null,
  val showDuration: Long? = null,
  val fadeInDuration: Long? = null,
  val fadeOutDuration: Long? = null,
)

data class SplashScreenHideOptions(
  val fadeOutDuration: Long? = null,
)

enum class AndroidSpinnerStyle(
  val wire: String,
) {
  Horizontal("horizontal"),
  Small("small"),
  Large("large"),
}

enum class IosSpinnerStyle(
  val wire: String,
) {
  Small("small"),
  Large("large"),
}

enum class SplashScaleMode(
  val wire: String,
) {
  Fill("fill"),
  AspectFill("aspectFill"),
  AspectFit("aspectFit"),
  Center("center"),
}

data class SplashScreenConfig(
  val backgroundColor: String? = null,
  val showSpinner: Boolean? = null,
  val spinnerColor: String? = null,
  val androidSpinnerStyle: AndroidSpinnerStyle? = null,
  val iosSpinnerStyle: IosSpinnerStyle? = null,
  val autoHide: Boolean? = null,
  val showDuration: Long? = null,
  val fadeInDuration: Long? = null,
  val fadeOutDuration: Long? = null,
  val scaleMode: SplashScaleMode? = null,
  val launchShowDuration: Long? = null,
  val launchAutoHide: Boolean? = null,
)

data class SplashScreenState(
  val visible: Boolean,
  val animating: Boolean,
)

data class SplashScreenCapabilities(
  val supported: Boolean,
  val spinnerSupported: Boolean,
  val configurable: Boolean,
  val dynamicBackground: Boolean,
)

interface SplashScreenProvider {
  suspend fun show(options: SplashScreenShowOptions? = null)

  suspend fun hide(options: SplashScreenHideOptions? = null)

  suspend fun getState(): SplashScreenState

  suspend fun isVisible(): Boolean

  suspend fun configure(config: SplashScreenConfig) {}

  suspend fun getCapabilities(): SplashScreenCapabilities
}

val splashScreenKey = Key<SplashScreenProvider>("splash-screen")

suspend fun hideSplashWhenReady(
  provider: SplashScreenProvider,
  condition: suspend () -> Boolean,
  options: SplashScreenHideOptions? = null,
) {
  if (condition()) {
    provider.hide(options)
  }
}

suspend fun <T> showSplashForMinDuration(
  provider: SplashScreenProvider,
  minDurationMs: Long,
  options: SplashScreenHideOptions? = null,
  clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
  task: suspend () -> T,
): T {
  val startTime = clock()
  try {
    val result = task()
    val elapsed = clock() - startTime
    val remaining = minDurationMs - elapsed
    if (remaining > 0L) {
      delay(remaining)
    }
    return result
  } finally {
    withContext(NonCancellable) {
      provider.hide(options)
    }
  }
}

class SplashController(
  private val provider: SplashScreenProvider,
) {
  private val loadingTasks = mutableSetOf<String>()
  private var isHidden = false

  val pendingCount: Int
    get() = loadingTasks.size

  val isComplete: Boolean
    get() = loadingTasks.isEmpty()

  fun startTask(taskId: String) {
    loadingTasks.add(taskId)
  }

  suspend fun completeTask(
    taskId: String,
    options: SplashScreenHideOptions? = null,
  ) {
    loadingTasks.remove(taskId)
    if (loadingTasks.isEmpty() && !isHidden) {
      isHidden = true
      provider.hide(options)
    }
  }

  suspend fun forceHide(options: SplashScreenHideOptions? = null) {
    loadingTasks.clear()
    isHidden = true
    provider.hide(options)
  }

  fun reset() {
    loadingTasks.clear()
    isHidden = false
  }
}
