@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.sqrt
import kotlin.time.Clock

data class Vector3D(
  val x: Double,
  val y: Double,
  val z: Double,
)

data class AccelerometerData(
  val x: Double,
  val y: Double,
  val z: Double,
  val timestamp: Long,
  val includesGravity: Boolean,
) {
  fun toVector3D(): Vector3D = Vector3D(x, y, z)
}

data class GyroscopeData(
  val x: Double,
  val y: Double,
  val z: Double,
  val timestamp: Long,
) {
  fun toVector3D(): Vector3D = Vector3D(x, y, z)
}

data class MagnetometerData(
  val x: Double,
  val y: Double,
  val z: Double,
  val timestamp: Long,
) {
  fun toVector3D(): Vector3D = Vector3D(x, y, z)
}

data class OrientationData(
  val alpha: Double,
  val beta: Double,
  val gamma: Double,
  val timestamp: Long,
  val absolute: Boolean,
)

data class MotionData(
  val accelerationIncludingGravity: AccelerometerData? = null,
  val acceleration: AccelerometerData? = null,
  val rotationRate: GyroscopeData? = null,
  val orientation: OrientationData? = null,
  val interval: Double,
  val timestamp: Long,
)

data class SensorOptions(
  val frequency: Double = 60.0,
)

data class ShakeOptions(
  val threshold: Double = 15.0,
  val minShakes: Int = 3,
  val timeWindow: Long = 1000L,
)

data class MotionCapabilities(
  val supported: Boolean,
  val hasAccelerometer: Boolean,
  val hasGyroscope: Boolean,
  val hasMagnetometer: Boolean,
  val hasOrientation: Boolean,
  val requiresPermission: Boolean,
)

enum class MotionPermissionStatus(
  val wire: String,
) {
  Granted("granted"),
  Denied("denied"),
  Prompt("prompt"),
  Unsupported("unsupported"),
}

interface MotionProvider {
  fun startAccelerometer(
    callback: (AccelerometerData) -> Unit,
    options: SensorOptions? = null,
  ): () -> Unit

  fun startGyroscope(
    callback: (GyroscopeData) -> Unit,
    options: SensorOptions? = null,
  ): () -> Unit

  fun startMagnetometer(
    callback: (MagnetometerData) -> Unit,
    options: SensorOptions? = null,
  ): () -> Unit

  fun startOrientation(
    callback: (OrientationData) -> Unit,
    options: SensorOptions? = null,
  ): () -> Unit

  fun startMotion(
    callback: (MotionData) -> Unit,
    options: SensorOptions? = null,
  ): () -> Unit

  suspend fun getAccelerometer(): AccelerometerData

  suspend fun getGyroscope(): GyroscopeData

  suspend fun getOrientation(): OrientationData

  suspend fun getPermissionStatus(): MotionPermissionStatus

  suspend fun requestPermission(): MotionPermissionStatus

  suspend fun getCapabilities(): MotionCapabilities
}

val motionKey = Key<MotionProvider>("motion")

fun vectorMagnitude(v: Vector3D): Double = sqrt(v.x * v.x + v.y * v.y + v.z * v.z)

fun vectorNormalize(v: Vector3D): Vector3D {
  val mag = vectorMagnitude(v)
  if (mag == 0.0) return Vector3D(0.0, 0.0, 0.0)
  return Vector3D(v.x / mag, v.y / mag, v.z / mag)
}

fun vectorDot(
  a: Vector3D,
  b: Vector3D,
): Double = a.x * b.x + a.y * b.y + a.z * b.z

fun vectorCross(
  a: Vector3D,
  b: Vector3D,
): Vector3D =
  Vector3D(
    x = a.y * b.z - a.z * b.y,
    y = a.z * b.x - a.x * b.z,
    z = a.x * b.y - a.y * b.x,
  )

data class TiltAngle(
  val pitch: Double,
  val roll: Double,
)

class ShakeDetector(
  private val provider: MotionProvider,
  private val onShake: () -> Unit,
  options: ShakeOptions = ShakeOptions(),
  private val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
  private val threshold = options.threshold
  private val minShakes = options.minShakes
  private val timeWindow = options.timeWindow
  private val shakeEvents = mutableListOf<Long>()
  private var lastMagnitude = 0.0
  private var stopFn: (() -> Unit)? = null

  private fun processAcceleration(data: AccelerometerData) {
    val mag = vectorMagnitude(data.toVector3D())
    val deltaMag = abs(mag - lastMagnitude)
    lastMagnitude = mag

    if (deltaMag > threshold) {
      val now = clock()
      shakeEvents.add(now)
      shakeEvents.removeAll { timestamp -> now - timestamp >= timeWindow }
      if (shakeEvents.size >= minShakes) {
        onShake()
        shakeEvents.clear()
      }
    }
  }

  fun start() {
    if (stopFn == null) {
      stopFn =
        provider.startAccelerometer(
          callback = { data -> processAcceleration(data) },
          options = SensorOptions(frequency = 30.0),
        )
    }
  }

  fun stop() {
    stopFn?.invoke()
    stopFn = null
    shakeEvents.clear()
  }
}

class TiltDetector(
  private val provider: MotionProvider,
  private val onChange: (TiltAngle) -> Unit,
  private val options: SensorOptions? = null,
) {
  private var stopFn: (() -> Unit)? = null

  fun start() {
    if (stopFn == null) {
      stopFn =
        provider.startAccelerometer(
          callback = { data ->
            val pitch = atan2(data.y, data.z) * (180.0 / PI)
            val roll = atan2(data.x, data.z) * (180.0 / PI)
            onChange(TiltAngle(pitch = pitch, roll = roll))
          },
          options = options,
        )
    }
  }

  fun stop() {
    stopFn?.invoke()
    stopFn = null
  }
}

class StepCounter(
  private val provider: MotionProvider,
  private val onStep: (Int) -> Unit,
) {
  private val threshold = 1.2
  private var stepCount = 0
  private var lastPeak = 0.0
  private var lastValley = 0.0
  private var stopFn: (() -> Unit)? = null

  fun start() {
    if (stopFn == null) {
      stopFn =
        provider.startAccelerometer(
          callback = { data ->
            val mag = vectorMagnitude(data.toVector3D())
            if (mag > lastPeak && mag > 10.0 + threshold) {
              if (lastPeak - lastValley > threshold) {
                stepCount++
                onStep(stepCount)
              }
              lastValley = mag
            }
            if (mag < lastValley) {
              lastValley = mag
            }
            lastPeak = mag
          },
          options = SensorOptions(frequency = 30.0),
        )
    }
  }

  fun stop() {
    stopFn?.invoke()
    stopFn = null
  }

  fun getCount(): Int = stepCount

  fun reset() {
    stepCount = 0
  }
}
