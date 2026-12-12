package dev.molecule

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map

enum class ChargingState { Charging, Discharging, Full, NotCharging, Unknown }

data class BatteryStatus(
  val level: Double,
  val chargingState: ChargingState,
  val isLowPowerMode: Boolean = false,
  val chargingTimeSeconds: Long? = null,
  val dischargingTimeSeconds: Long? = null,
) {
  init {
    require(level in 0.0..1.0)
  }

  val isCharging get() = chargingState == ChargingState.Charging || chargingState == ChargingState.Full
  val isLow get() = level <= 0.2
  val isCritical get() = level <= 0.05
}

data class DeviceChange<T>(
  val previous: T,
  val current: T,
)

fun <T : Any> Flow<T>.changes(): Flow<DeviceChange<T>> =
  flow {
    var previous: T? = null
    distinctUntilChanged().collect { current ->
      previous?.let { emit(DeviceChange(it, current)) }
      previous = current
    }
  }

interface BatteryProvider {
  val status: BatteryStatus
  val readings: Flow<BatteryStatus>
  val chargingChanges get() = readings.map { it.isCharging }.changes().map { it.current }

  fun low(threshold: Double = 0.2): Flow<Double> {
    require(threshold in 0.0..1.0)
    return readings.changes().filter { it.previous.level > threshold && it.current.level <= threshold }.map { it.current.level }
  }

  fun critical(threshold: Double = 0.05) = low(threshold)
}

enum class ConnectionType { Wifi, Cellular, Ethernet, Bluetooth, Vpn, Other, None, Unknown }

data class NetworkStatus(
  val connected: Boolean,
  val connectionType: ConnectionType,
  val metered: Boolean? = null,
  val downlinkKbps: Int? = null,
  val uplinkKbps: Int? = null,
  val saveData: Boolean? = null,
)

interface NetworkProvider {
  val status: NetworkStatus
  val readings: Flow<NetworkStatus>
  val online get() = readings.map { it.connected }.changes().filter { it.current }
  val offline get() = readings.map { it.connected }.changes().filter { !it.current }
}

enum class ImpactStyle(
  val amplitude: Int,
  val durationMillis: Long,
) {
  Light(60, 12),
  Medium(128, 22),
  Heavy(230, 40),
  Rigid(255, 12),
  Soft(45, 34),
}

enum class Feedback { Success, Warning, Error }

sealed interface Haptic {
  val durationMillis: Long

  data class Impact(
    val style: ImpactStyle = ImpactStyle.Medium,
    override val durationMillis: Long = style.durationMillis,
  ) : Haptic

  data class Pause(
    override val durationMillis: Long,
  ) : Haptic
}

interface HapticsProvider {
  val supported: Boolean

  fun playPattern(pattern: List<Haptic>)

  fun impact(style: ImpactStyle = ImpactStyle.Medium) = playPattern(listOf(Haptic.Impact(style)))

  fun selection() = impact(ImpactStyle.Light)

  fun vibrate(durationMillis: Long = 100) = playPattern(listOf(Haptic.Impact(durationMillis = durationMillis)))

  fun notification(type: Feedback = Feedback.Success) {
    val styles =
      when (type) {
        Feedback.Success -> listOf(ImpactStyle.Light, ImpactStyle.Medium)
        Feedback.Warning -> listOf(ImpactStyle.Heavy, ImpactStyle.Light)
        Feedback.Error -> List(3) { ImpactStyle.Heavy }
      }
    playPattern(
      buildList {
        styles.forEachIndexed { index, style ->
          if (index > 0) add(Haptic.Pause(65))
          add(Haptic.Impact(style))
        }
      },
    )
  }
}

object NativeServices {
  val battery = Key<BatteryProvider>("battery")
  val network = Key<NetworkProvider>("network")
  val haptics = Key<HapticsProvider>("haptics")
}

/** Vibration API alternates on and off durations, starting with on. */
fun vibrationTimings(pattern: List<Haptic>): List<Long> {
  val values = mutableListOf<Long>()
  for (part in pattern) {
    require(part.durationMillis >= 0)
    if (part.durationMillis == 0L)continue
    val impact = part is Haptic.Impact
    if ((values.size % 2 == 0) == impact) {
      values.add(part.durationMillis)
    } else if (values.isEmpty()) {
      values.addAll(listOf(0L, part.durationMillis))
    } else {
      val previous = values.last()
      require(previous <= Long.MAX_VALUE - part.durationMillis)
      values[values.lastIndex] = previous + part.durationMillis
    }
  }
  return values
}
