package dev.molecule
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

val brightnessKey = Key<BrightnessProvider>("brightness")

data class BrightnessState(
  val brightness: Float,
  val isAuto: Boolean,
  val systemBrightness: Float?,
  val keepScreenOn: Boolean,
)

data class BrightnessOptions(
  val persist: Boolean = false,
  val animate: Boolean = false,
  val animationDuration: Int = 300,
)

data class BrightnessCapabilities(
  val supported: Boolean,
  val canControlAuto: Boolean,
  val canKeepScreenOn: Boolean,
  val canReadSystemBrightness: Boolean,
  val minBrightness: Float = 0f,
  val maxBrightness: Float = 1f,
)

fun clampBrightness(value: Float): Float = value.coerceIn(0f, 1f)

fun brightnessPercentage(value: Float) = (value * 100).roundToInt()

fun brightnessFromPercentage(value: Int) = value / 100f

fun brightnessFromPercentage(value: Double): Float = (value / 100.0).toFloat()

interface BrightnessProvider {
  suspend fun getState(): BrightnessState

  suspend fun getBrightness() = getState().brightness

  suspend fun isAutoBrightness() = getState().isAuto

  suspend fun isKeepScreenOn() = getState().keepScreenOn

  suspend fun setBrightness(
    value: Float,
    options: BrightnessOptions = BrightnessOptions(),
  )

  suspend fun setAutoBrightness(enabled: Boolean)

  suspend fun setKeepScreenOn(keepOn: Boolean)

  suspend fun reset()

  val capabilities: BrightnessCapabilities

  suspend fun setMax() = setBrightness(capabilities.maxBrightness)

  suspend fun setMin() = setBrightness(capabilities.minBrightness)

  suspend fun setHalf() = setBrightness(0.5f)

  suspend fun increase(amount: Float = 0.1f) = setBrightness((getBrightness() + amount).coerceIn(0f, 1f))

  suspend fun decrease(amount: Float = 0.1f) = increase(-amount)
}

suspend fun <T> BrightnessProvider.withBrightness(
  value: Float,
  block: suspend () -> T,
): T {
  val state = getState()
  try {
    setBrightness(value)
    return block()
  } finally {
    withContext(NonCancellable) {
      if (state.isAuto && capabilities.canControlAuto) setAutoBrightness(true) else setBrightness(state.brightness)
    }
  }
}

/** Run on the UI dispatcher. A later request supersedes a pending transition. */
class BrightnessController(
  private val provider: BrightnessProvider,
) {
  private var generation = 0L
  var isAnimating = false
    private set

  fun stop() {
    generation++
    isAnimating = false
  }

  suspend fun animateTo(
    target: Float,
    duration: Int = 300,
  ) {
    require(target.isFinite())
    val request = ++generation
    isAnimating = true
    try {
      val start = provider.getBrightness()
      val delta = target.coerceIn(0f, 1f) - start
      var elapsed = 0
      do {
        if (request != generation) return
        if (duration > elapsed) {
          val step = minOf(16, duration - elapsed)
          delay(step.toLong())
          elapsed += step
        }
        if (request != generation) return
        val remaining = if (duration <= 0) 0f else 1f - elapsed.toFloat() / duration
        val next = start + delta * (1f - remaining * remaining * remaining)
        provider.setBrightness(if (elapsed >= duration) target.coerceIn(0f, 1f) else next)
      } while (elapsed < duration)
    } finally {
      if (generation == request) isAnimating = false
    }
  }
}
