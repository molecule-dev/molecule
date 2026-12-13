package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class MotionTest {
  private class FakeMotionProvider : MotionProvider {
    val accelListeners = mutableListOf<(AccelerometerData) -> Unit>()
    val gyroListeners = mutableListOf<(GyroscopeData) -> Unit>()
    val magListeners = mutableListOf<(MagnetometerData) -> Unit>()
    val orientListeners = mutableListOf<(OrientationData) -> Unit>()
    val motionListeners = mutableListOf<(MotionData) -> Unit>()
    val startAccelOptions = mutableListOf<SensorOptions?>()

    override fun startAccelerometer(
      callback: (AccelerometerData) -> Unit,
      options: SensorOptions?,
    ): () -> Unit {
      startAccelOptions.add(options)
      accelListeners.add(callback)
      return { accelListeners.remove(callback) }
    }

    override fun startGyroscope(
      callback: (GyroscopeData) -> Unit,
      options: SensorOptions?,
    ): () -> Unit {
      gyroListeners.add(callback)
      return { gyroListeners.remove(callback) }
    }

    override fun startMagnetometer(
      callback: (MagnetometerData) -> Unit,
      options: SensorOptions?,
    ): () -> Unit {
      magListeners.add(callback)
      return { magListeners.remove(callback) }
    }

    override fun startOrientation(
      callback: (OrientationData) -> Unit,
      options: SensorOptions?,
    ): () -> Unit {
      orientListeners.add(callback)
      return { orientListeners.remove(callback) }
    }

    override fun startMotion(
      callback: (MotionData) -> Unit,
      options: SensorOptions?,
    ): () -> Unit {
      motionListeners.add(callback)
      return { motionListeners.remove(callback) }
    }

    override suspend fun getAccelerometer(): AccelerometerData = AccelerometerData(0.0, 0.0, 9.8, 100L, includesGravity = true)

    override suspend fun getGyroscope(): GyroscopeData = GyroscopeData(0.1, 0.2, 0.3, 100L)

    override suspend fun getOrientation(): OrientationData = OrientationData(90.0, 10.0, -5.0, 100L, absolute = true)

    override suspend fun getPermissionStatus(): MotionPermissionStatus = MotionPermissionStatus.Prompt

    override suspend fun requestPermission(): MotionPermissionStatus = MotionPermissionStatus.Granted

    override suspend fun getCapabilities(): MotionCapabilities =
      MotionCapabilities(
        supported = true,
        hasAccelerometer = true,
        hasGyroscope = true,
        hasMagnetometer = true,
        hasOrientation = true,
        requiresPermission = true,
      )

    fun emitAccel(
      x: Double,
      y: Double,
      z: Double,
      timestamp: Long = 1L,
    ) {
      val reading = AccelerometerData(x, y, z, timestamp, includesGravity = true)
      accelListeners.toList().forEach { it(reading) }
    }
  }

  @Test
  fun motionVectorMathMagnitudeNormalizeDotAndCross() {
    assertEquals(5.0, vectorMagnitude(Vector3D(3.0, 4.0, 0.0)), 1e-9)
    assertEquals(0.0, vectorMagnitude(Vector3D(0.0, 0.0, 0.0)), 1e-9)

    val unit = vectorNormalize(Vector3D(3.0, 4.0, 0.0))
    assertEquals(0.6, unit.x, 1e-9)
    assertEquals(0.8, unit.y, 1e-9)
    assertEquals(0.0, unit.z, 1e-9)
    assertEquals(Vector3D(0.0, 0.0, 0.0), vectorNormalize(Vector3D(0.0, 0.0, 0.0)))

    assertEquals(0.0, vectorDot(Vector3D(1.0, 0.0, 0.0), Vector3D(0.0, 1.0, 0.0)), 1e-9)
    assertEquals(32.0, vectorDot(Vector3D(1.0, 2.0, 3.0), Vector3D(4.0, 5.0, 6.0)), 1e-9)

    assertEquals(
      Vector3D(0.0, 0.0, 1.0),
      vectorCross(Vector3D(1.0, 0.0, 0.0), Vector3D(0.0, 1.0, 0.0)),
    )
    assertEquals(
      Vector3D(0.0, 0.0, -1.0),
      vectorCross(Vector3D(0.0, 1.0, 0.0), Vector3D(1.0, 0.0, 0.0)),
    )
  }

  @Test
  fun shakeDetectorRespectsThresholdMinShakesTimeWindowAndStop() {
    val provider = FakeMotionProvider()
    var now = 1000L
    var shakes = 0
    val detector =
      ShakeDetector(
        provider = provider,
        onShake = { shakes++ },
        options = ShakeOptions(threshold = 15.0, minShakes = 3, timeWindow = 1000L),
        clock = { now },
      )

    detector.start()
    detector.start() // Idempotent
    assertEquals(1, provider.accelListeners.size)
    assertEquals(30.0, provider.startAccelOptions.first()?.frequency)

    // Small deltas below threshold do not count.
    provider.emitAccel(0.0, 0.0, 9.8)
    provider.emitAccel(0.0, 0.0, 12.0)
    assertEquals(0, shakes)

    // Two spikes, then advance past timeWindow so old events expire.
    now = 2000L
    provider.emitAccel(30.0, 0.0, 0.0)
    now = 2100L
    provider.emitAccel(0.0, 0.0, 0.0)
    assertEquals(0, shakes)

    now = 3500L // > 1000ms later: previous 2 events expire
    provider.emitAccel(30.0, 0.0, 0.0)
    assertEquals(0, shakes)

    // Two more within the 1000ms window -> triggers shake and resets buffer.
    now = 3700L
    provider.emitAccel(0.0, 0.0, 0.0)
    now = 3900L
    provider.emitAccel(25.0, 0.0, 0.0)
    assertEquals(1, shakes)

    detector.stop()
    assertEquals(0, provider.accelListeners.size)
  }

  @Test
  fun tiltDetectorComputesPitchAndRollDegreesFromAccelerometer() {
    val provider = FakeMotionProvider()
    val tilts = mutableListOf<TiltAngle>()
    val detector = TiltDetector(provider, { tilts.add(it) }, SensorOptions(frequency = 20.0))

    detector.start()
    provider.emitAccel(0.0, 0.0, 9.8)
    provider.emitAccel(0.0, 9.8, 9.8)
    provider.emitAccel(9.8, 0.0, 9.8)
    detector.stop()
    provider.emitAccel(9.8, 9.8, 9.8)

    assertEquals(3, tilts.size)
    assertEquals(0.0, tilts[0].pitch, 1e-6)
    assertEquals(0.0, tilts[0].roll, 1e-6)
    assertEquals(45.0, tilts[1].pitch, 1e-6)
    assertEquals(0.0, tilts[1].roll, 1e-6)
    assertEquals(0.0, tilts[2].pitch, 1e-6)
    assertEquals(45.0, tilts[2].roll, 1e-6)
  }

  @Test
  fun stepCounterDetectsPeaksAboveThresholdAndResets() {
    val provider = FakeMotionProvider()
    val observedSteps = mutableListOf<Int>()
    val counter = StepCounter(provider) { observedSteps.add(it) }

    counter.start()
    // Valley -> rise -> peak > 11.2 where (lastPeak - lastValley > 1.2)
    provider.emitAccel(0.0, 0.0, 9.0)
    provider.emitAccel(0.0, 0.0, 10.8)
    provider.emitAccel(0.0, 0.0, 12.5)
    assertEquals(1, counter.getCount())
    assertEquals(listOf(1), observedSteps)

    // Second step cycle
    provider.emitAccel(0.0, 0.0, 8.5)
    provider.emitAccel(0.0, 0.0, 10.5)
    provider.emitAccel(0.0, 0.0, 13.0)
    assertEquals(2, counter.getCount())
    assertEquals(listOf(1, 2), observedSteps)

    counter.reset()
    assertEquals(0, counter.getCount())
    counter.stop()
    assertEquals(0, provider.accelListeners.size)
  }

  @Test
  fun motionProviderRegistryAndSensorSubscriptions() =
    runTest {
      val registry = Registry()
      val fake = FakeMotionProvider()
      registry.bond(motionKey, fake)

      val provider = registry.getProvider(motionKey)
      assertEquals(MotionPermissionStatus.Prompt, provider.getPermissionStatus())
      assertEquals(MotionPermissionStatus.Granted, provider.requestPermission())
      assertTrue(provider.getCapabilities().hasGyroscope)
      assertEquals(9.8, provider.getAccelerometer().z, 1e-9)
      assertEquals(0.2, provider.getGyroscope().y, 1e-9)
      assertEquals(90.0, provider.getOrientation().alpha, 1e-9)

      val stopGyro = provider.startGyroscope({})
      val stopMag = provider.startMagnetometer({})
      val stopOrient = provider.startOrientation({})
      val stopMotion = provider.startMotion({})
      assertEquals(1, fake.gyroListeners.size)
      assertEquals(1, fake.magListeners.size)
      assertEquals(1, fake.orientListeners.size)
      assertEquals(1, fake.motionListeners.size)
      stopGyro()
      stopMag()
      stopOrient()
      stopMotion()
      assertEquals(0, fake.gyroListeners.size)
      assertEquals(0, fake.motionListeners.size)
    }
}
