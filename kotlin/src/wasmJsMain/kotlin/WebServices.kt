@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.browser.window
import kotlinx.coroutines.await
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import org.w3c.dom.events.Event
import org.w3c.dom.events.EventTarget
import kotlin.js.Promise

@JsFun("() => navigator.connection || null")
private external fun connection(): EventTarget?

@JsFun("() => navigator.connection?.type || 'unknown'")
private external fun networkType(): String

@JsFun("() => navigator.connection?.downlink ?? -1")
private external fun downlink(): Double

@JsFun("() => navigator.connection?.saveData === true")
private external fun saveData(): Boolean

@JsFun("() => navigator.connection?.effectiveType || ''")
private external fun effectiveType(): String

@JsFun("() => navigator.connection?.rtt ?? -1")
private external fun rtt(): Int

private fun <T> observeBrowserEvents(
  events: List<Pair<EventTarget, String>>,
  read: () -> T,
) = callbackFlow {
  val update: (Event) -> Unit = { trySend(read()) }
  events.forEach { (target, name) -> target.addEventListener(name, update) }
  trySend(read())
  awaitClose { events.forEach { (target, name) -> target.removeEventListener(name, update) } }
}.distinctUntilChanged()

object WebNetwork : NetworkProvider {
  override val capabilities: NetworkCapabilities
    get() =
      NetworkCapabilities(
        supported = true,
        canDetectConnectionType = connection() != null,
        canDetectCellularGeneration = connection() != null,
        canEstimateSpeed = connection() != null,
        canDetectMetered = connection() != null,
      )
  override val status: NetworkStatus
    get() {
      val online = window.navigator.onLine
      val effective = effectiveType().lowercase()
      val type =
        if (!online) {
          ConnectionType.None
        } else {
          ConnectionType.entries.firstOrNull {
            it.name.equals(networkType(), true)
          } ?: when (effective) {
            "4g" -> ConnectionType.Wifi
            "3g", "2g", "slow-2g" -> ConnectionType.Cellular
            else -> ConnectionType.Unknown
          }
        }
      val gen =
        when (effective) {
          "2g", "slow-2g" -> CellularGeneration.G2
          "3g" -> CellularGeneration.G3
          "4g" -> CellularGeneration.G4
          "5g" -> CellularGeneration.G5
          else -> null
        }
      val metered = if (effective == "3g" || effective == "2g" || effective == "slow-2g") true else null
      return NetworkStatus(
        online,
        type,
        metered = metered,
        downlinkKbps = downlink().takeIf { it >= 0 }?.let { (it * 1000).toInt() },
        saveData = if (connection() != null) saveData() else null,
        cellularGeneration = gen,
        rttMs = rtt().takeIf { it >= 0 },
      )
    }
  override val readings get() =
    observeBrowserEvents(
      buildList {
        add(window to "online")
        add(window to "offline")
        connection()?.let { add(it to "change") }
      },
    ) { status }
}

@JsFun("() => navigator.getBattery ? navigator.getBattery().catch(() => null) : Promise.resolve(null)")
private external fun getBattery(): Promise<EventTarget?>

@JsFun("battery => battery.level")
private external fun batteryLevel(battery: EventTarget): Double

@JsFun("battery => battery.charging")
private external fun charging(battery: EventTarget): Boolean

@JsFun("battery => battery.chargingTime")
private external fun chargingTime(battery: EventTarget): Double

@JsFun("battery => battery.dischargingTime")
private external fun dischargingTime(battery: EventTarget): Double

class WebBattery private constructor(
  private val battery: EventTarget,
) : BatteryProvider {
  override val capabilities =
    BatteryCapabilities(
      supported = true,
      hasChargingTime = true,
      hasDischargingTime = true,
      hasLowPowerMode = false,
      hasChargingState = true,
    )
  override val status: BatteryStatus get() {
    val level = batteryLevel(battery).coerceIn(0.0, 1.0)
    val mode =
      when {
        !charging(battery) -> ChargingState.Discharging
        level == 1.0 -> ChargingState.Full
        else -> ChargingState.Charging
      }
    return BatteryStatus(
      level,
      mode,
      chargingTimeSeconds = chargingTime(battery).takeIf { it.isFinite() }?.toLong(),
      dischargingTimeSeconds = dischargingTime(battery).takeIf { it.isFinite() }?.toLong(),
    )
  }
  override val readings get() =
    observeBrowserEvents(
      listOf("levelchange", "chargingchange", "chargingtimechange", "dischargingtimechange").map { battery to it },
    ) { status }

  companion object {
    suspend fun open(): WebBattery? = getBattery().await<EventTarget?>()?.let { WebBattery(it) }
  }
}

@JsFun("() => typeof navigator.vibrate === 'function'")
private external fun hasVibration(): Boolean

@JsFun("pattern => navigator.vibrate(JSON.parse(pattern))")
private external fun vibratePattern(pattern: String): Boolean

object WebHaptics : HapticsProvider {
  override val supported get() = hasVibration()

  override fun playPattern(pattern: List<Haptic>) {
    if (!supported)return
    vibratePattern(vibrationTimings(pattern).joinToString(prefix = "[", postfix = "]"))
  }
}

fun installBrowserServices(
  registry: Registry,
  host: org.w3c.dom.Window = window,
) {
  registry.bond(geolocationKey, WebLocation)
  registry.bond(shareKey, browserShare())
  registry.bond(deviceKey, WebDeviceInfo())
  registry.bond(orientationKey, WebOrientation(host))
  registry.bond(badgeKey, browserBadge())
  registry.bond(NativeServices.network, WebNetwork)
  registry.bond(NativeServices.haptics, WebHaptics)
  registry.get(lifecycleKey)?.close()
  registry.bond(lifecycleKey, browserLifecycle(registry, host))
}
