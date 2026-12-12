package dev.molecule

import kotlinx.coroutines.flow.asFlow
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class NativeServicesTest {
  @Test
  fun batteryThresholdsOnlyEmitWhenCrossed() =
    runBlocking {
      val samples =
        listOf(0.9, 0.2, 0.1, 0.05, 0.05, 0.0).map {
          BatteryStatus(it, ChargingState.Discharging)
        } + BatteryStatus(0.3, ChargingState.Charging)
      val source =
        object : BatteryProvider {
          override val status = samples.last()
          override val readings = samples.asFlow()
        }
      assertEquals(listOf(0.2), source.low().toList())
      assertEquals(listOf(0.05), source.critical().toList())
      assertEquals(listOf(true), source.chargingChanges.toList())
      assertTrue(source.status.isCharging)
      assertTrue(samples[3].isCritical && samples[3].isLow)
      assertFailsWith<IllegalArgumentException> { source.low(2.0) }
      Unit
    }

  @Test
  fun networkChangesIgnoreTransportSwitchesWhileOnline() =
    runBlocking {
      val samples =
        listOf(
          NetworkStatus(false, ConnectionType.None),
          NetworkStatus(true, ConnectionType.Wifi),
          NetworkStatus(true, ConnectionType.Cellular),
          NetworkStatus(false, ConnectionType.None),
        )
      val provider =
        object : NetworkProvider {
          override val status = samples.last()
          override val readings = samples.asFlow()
        }
      assertEquals(listOf(DeviceChange(false, true)), provider.online.toList())
      assertEquals(listOf(DeviceChange(true, false)), provider.offline.toList())
      assertEquals(
        3,
        provider.readings
          .changes()
          .toList()
          .size,
      )
    }

  @Test
  fun feedbackSeparatesPulsesAndRespectsDuration() {
    val played = mutableListOf<List<Haptic>>()
    val provider =
      object : HapticsProvider {
        override val supported = true

        override fun playPattern(pattern: List<Haptic>) {
          played.add(pattern)
        }
      }
    provider.selection()
    provider.vibrate(87)
    provider.notification(Feedback.Error)
    assertEquals(listOf<Haptic>(Haptic.Impact(ImpactStyle.Light)), played[0])
    assertEquals(87L, played[1].single().durationMillis)
    assertEquals(3, played[2].filterIsInstance<Haptic.Impact>().size)
    assertEquals(2, played[2].filterIsInstance<Haptic.Pause>().size)
  }
}
