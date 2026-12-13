package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.time.Clock
import kotlin.time.ExperimentalTime

enum class ChargingState { Charging, Discharging, Full, NotCharging, Unknown }

data class BatteryCapabilities(
  val supported: Boolean,
  val hasChargingTime: Boolean = false,
  val hasDischargingTime: Boolean = false,
  val hasLowPowerMode: Boolean = false,
  val hasChargingState: Boolean = true,
)

data class BatteryThresholds(
  val low: Double = 0.2,
  val critical: Double = 0.05,
)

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

data class BatteryChangeEvent(
  val previous: BatteryStatus,
  val current: BatteryStatus,
) {
  val levelChanged: Boolean get() = previous.level != current.level
  val chargingChanged: Boolean get() = previous.isCharging != current.isCharging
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
  val capabilities: BatteryCapabilities
    get() = BatteryCapabilities(supported = true)
  val batteryChanges get() = readings.changes().map { BatteryChangeEvent(it.previous, it.current) }
  val chargingChanges get() = readings.map { it.isCharging }.changes().map { it.current }

  fun getLevel(): Double = status.level

  fun isCharging(): Boolean = status.isCharging

  fun isLowPowerMode(): Boolean = status.isLowPowerMode

  fun low(threshold: Double = 0.2): Flow<Double> {
    require(threshold in 0.0..1.0)
    return readings.changes().filter { it.previous.level > threshold && it.current.level <= threshold }.map { it.current.level }
  }

  fun critical(threshold: Double = 0.05) = low(threshold)
}

fun batteryPercentage(level: Double): Int = (level.coerceIn(0.0, 1.0) * 100.0).roundToInt()

fun batteryLevelText(level: Double): String = "${batteryPercentage(level)}%"

fun batteryChargingStateText(
  state: ChargingState,
  translate: ((String, String) -> String)? = null,
): String {
  val (key, fallback) =
    when (state) {
      ChargingState.Charging -> "battery.charging" to "Charging"
      ChargingState.Discharging -> "battery.discharging" to "On battery"
      ChargingState.Full -> "battery.full" to "Full"
      ChargingState.NotCharging -> "battery.not-charging" to "Not charging"
      ChargingState.Unknown -> "battery.unknown" to "Unknown"
    }
  return translate?.invoke(key, fallback) ?: fallback
}

fun formatBatteryRemainingTime(
  seconds: Double?,
  translate: ((String, String, Map<String, String>) -> String)? = null,
): String {
  if (seconds == null || !seconds.isFinite() || seconds <= 0.0) {
    return translate?.invoke("battery.remainingUnknown", "Unknown", emptyMap()) ?: "Unknown"
  }
  val totalMinutes = floor(seconds / 60.0).toLong()
  val hours = totalMinutes / 60L
  val minutes = totalMinutes % 60L
  return if (hours > 0L) {
    val fallback = "${hours}h ${minutes}m"
    translate?.invoke("battery.remainingTime", fallback, mapOf("hours" to "$hours", "minutes" to "$minutes")) ?: fallback
  } else {
    val fallback = "${minutes}m"
    translate?.invoke("battery.remainingMinutes", fallback, mapOf("minutes" to "$minutes")) ?: fallback
  }
}

fun batteryIcon(status: BatteryStatus): String {
  if (status.isCharging) return "battery-charging"
  val pct = batteryPercentage(status.level)
  return when {
    pct >= 90 -> "battery-full"
    pct >= 75 -> "battery-three-quarters"
    pct >= 50 -> "battery-half"
    pct >= 25 -> "battery-quarter"
    else -> "battery-empty"
  }
}

fun isBatteryAboveThreshold(
  level: Double,
  threshold: Double,
): Boolean = level > threshold

@OptIn(ExperimentalTime::class)
suspend fun BatteryProvider.waitForLevel(
  targetLevel: Double,
  timeoutMs: Long = 30_000L,
  checkIntervalMs: Long = 1_000L,
  nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
): Boolean {
  val start = nowMs()
  while (true) {
    if (status.level >= targetLevel) return true
    if (nowMs() - start >= timeoutMs) return false
    delay(checkIntervalMs)
  }
}

class BatteryAwareExecutor(
  private val provider: BatteryProvider,
  private val minimumLevel: Double = 0.2,
) {
  fun canExecute(): Boolean = provider.status.level >= minimumLevel

  suspend fun <T> execute(
    task: suspend () -> T,
    fallback: (suspend () -> T)? = null,
  ): T? =
    if (canExecute()) {
      task()
    } else {
      fallback?.invoke()
    }
}

enum class ConnectionType { Wifi, Cellular, Ethernet, Bluetooth, Vpn, Other, None, Unknown }

enum class CellularGeneration { G2, G3, G4, G5, Unknown }

data class NetworkCapabilities(
  val supported: Boolean,
  val canDetectConnectionType: Boolean = true,
  val canDetectCellularGeneration: Boolean = false,
  val canEstimateSpeed: Boolean = false,
  val canDetectMetered: Boolean = false,
)

data class NetworkStatus(
  val connected: Boolean,
  val connectionType: ConnectionType,
  val metered: Boolean? = null,
  val downlinkKbps: Int? = null,
  val uplinkKbps: Int? = null,
  val saveData: Boolean? = null,
  val cellularGeneration: CellularGeneration? = null,
  val isAirplaneMode: Boolean? = null,
  val rttMs: Int? = null,
)

data class NetworkChangeEvent(
  val previous: NetworkStatus,
  val current: NetworkStatus,
) {
  val connectivityChanged: Boolean get() = previous.connected != current.connected
  val connectionTypeChanged: Boolean get() = previous.connectionType != current.connectionType
}

interface NetworkProvider {
  val status: NetworkStatus
  val readings: Flow<NetworkStatus>
  val capabilities: NetworkCapabilities
    get() = NetworkCapabilities(supported = true)
  val networkChanges get() = readings.changes().map { NetworkChangeEvent(it.previous, it.current) }
  val online get() = readings.map { it.connected }.changes().filter { it.current }
  val offline get() = readings.map { it.connected }.changes().filter { !it.current }

  fun isConnected(): Boolean = status.connected

  fun getConnectionType(): ConnectionType = status.connectionType

  suspend fun checkConnectivity(url: String? = null): Boolean = status.connected
}

fun connectionTypeName(
  type: ConnectionType,
  translate: ((String, String) -> String)? = null,
): String {
  val (key, fallback) =
    when (type) {
      ConnectionType.Wifi -> "network.wifi" to "Wi-Fi"
      ConnectionType.Cellular -> "network.cellular" to "Cellular"
      ConnectionType.Ethernet -> "network.ethernet" to "Ethernet"
      ConnectionType.Bluetooth -> "network.bluetooth" to "Bluetooth"
      ConnectionType.Vpn -> "network.vpn" to "VPN"
      ConnectionType.Other -> "network.other" to "Other"
      ConnectionType.None -> "network.none" to "No connection"
      ConnectionType.Unknown -> "network.unknown" to "Unknown"
    }
  return translate?.invoke(key, fallback) ?: fallback
}

fun isSuitableForLargeDownload(status: NetworkStatus): Boolean {
  if (!status.connected) return false
  if (status.metered == true) return false
  if (status.saveData == true) return false
  if (status.connectionType == ConnectionType.Cellular) return false
  return true
}

@OptIn(ExperimentalTime::class)
suspend fun NetworkProvider.waitForConnection(
  timeoutMs: Long = 30_000L,
  checkIntervalMs: Long = 1_000L,
  nowMs: () -> Long = { Clock.System.now().toEpochMilliseconds() },
): Boolean {
  val start = nowMs()
  while (true) {
    val ok =
      try {
        isConnected()
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        false
      }
    if (ok) return true
    if (nowMs() - start >= timeoutMs) return false
    delay(checkIntervalMs)
  }
}

suspend fun <T> NetworkProvider.whenOnline(
  timeoutMs: Long = 30_000L,
  checkIntervalMs: Long = 100L,
  block: suspend () -> T,
): T {
  if (!waitForConnection(timeoutMs, checkIntervalMs)) {
    throw IllegalStateException("Network connection timeout")
  }
  return block()
}

class NetworkAwareClient<Req, Res>(
  private val provider: NetworkProvider,
  private val execute: suspend (Req) -> Res,
  private val queueOfflineRequests: Boolean = false,
  private val onOffline: (() -> Unit)? = null,
  private val onReconnect: (() -> Unit)? = null,
) {
  private var wasOffline = false
  private val queued = mutableListOf<Pair<Req, (Result<Res>) -> Unit>>()

  suspend fun request(req: Req): Res {
    if (!provider.isConnected()) {
      wasOffline = true
      onOffline?.invoke()
      if (!queueOfflineRequests) throw IllegalStateException("Network unavailable")
      var outcome: Result<Res>? = null
      queued.add(req to { outcome = it })
      return outcome?.getOrThrow() ?: throw IllegalStateException("Queued offline")
    }
    if (wasOffline) {
      wasOffline = false
      onReconnect?.invoke()
    }
    return execute(req)
  }

  fun enqueueOffline(
    req: Req,
    onResult: (Result<Res>) -> Unit,
  ) {
    wasOffline = true
    onOffline?.invoke()
    queued.add(req to onResult)
  }

  suspend fun flushQueued() {
    if (!provider.isConnected()) return
    if (wasOffline) {
      wasOffline = false
      onReconnect?.invoke()
    }
    val pending = queued.toList()
    queued.clear()
    for ((req, cb) in pending) {
      cb(runCatching { execute(req) })
    }
  }

  fun queuedCount(): Int = queued.size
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

data class HapticCapabilities(
  val supported: Boolean,
  val impactFeedback: Boolean = supported,
  val notificationFeedback: Boolean = supported,
  val selectionFeedback: Boolean = supported,
  val customPatterns: Boolean = supported,
)

object HapticPatterns {
  val doubleTap: List<Haptic> =
    listOf(Haptic.Impact(ImpactStyle.Light), Haptic.Pause(100), Haptic.Impact(ImpactStyle.Light))
  val tripleTap: List<Haptic> =
    listOf(
      Haptic.Impact(ImpactStyle.Light),
      Haptic.Pause(100),
      Haptic.Impact(ImpactStyle.Light),
      Haptic.Pause(100),
      Haptic.Impact(ImpactStyle.Light),
    )
  val success: List<Haptic> =
    listOf(Haptic.Impact(ImpactStyle.Light), Haptic.Pause(100), Haptic.Impact(ImpactStyle.Heavy))
  val error: List<Haptic> =
    listOf(
      Haptic.Impact(ImpactStyle.Heavy),
      Haptic.Pause(100),
      Haptic.Impact(ImpactStyle.Heavy),
      Haptic.Pause(100),
      Haptic.Impact(ImpactStyle.Heavy),
    )
  val warning: List<Haptic> =
    listOf(Haptic.Impact(ImpactStyle.Medium), Haptic.Pause(200), Haptic.Impact(ImpactStyle.Medium))
  val heartbeat: List<Haptic> =
    listOf(
      Haptic.Impact(ImpactStyle.Medium),
      Haptic.Pause(100),
      Haptic.Impact(ImpactStyle.Light),
      Haptic.Pause(400),
      Haptic.Impact(ImpactStyle.Medium),
      Haptic.Pause(100),
      Haptic.Impact(ImpactStyle.Light),
    )
}

interface HapticsProvider {
  val supported: Boolean
  val capabilities: HapticCapabilities
    get() = HapticCapabilities(supported = supported)

  fun playPattern(pattern: List<Haptic>)

  fun impact(style: ImpactStyle = ImpactStyle.Medium) = playPattern(listOf(Haptic.Impact(style)))

  fun selection() = impact(ImpactStyle.Light)

  fun vibrate(durationMillis: Long = 300) = playPattern(listOf(Haptic.Impact(durationMillis = durationMillis)))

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

fun Registry.isHapticsSupported(): Boolean = get(NativeServices.haptics)?.supported == true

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
    if (part.durationMillis == 0L) continue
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
