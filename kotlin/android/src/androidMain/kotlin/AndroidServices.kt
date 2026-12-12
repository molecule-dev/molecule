package dev.molecule

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.distinctUntilChanged

class AndroidBattery(
  private val context: Context,
) : BatteryProvider {
  private val power = requireNotNull(context.getSystemService(PowerManager::class.java))
  private val filter = IntentFilter(Intent.ACTION_BATTERY_CHANGED)

  private fun read(intent: Intent): BatteryStatus {
    val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
    val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
    check(scale > 0 && level in 0..scale)
    val state =
      when (intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)) {
        BatteryManager.BATTERY_STATUS_CHARGING -> ChargingState.Charging
        BatteryManager.BATTERY_STATUS_DISCHARGING -> ChargingState.Discharging
        BatteryManager.BATTERY_STATUS_FULL -> ChargingState.Full
        BatteryManager.BATTERY_STATUS_NOT_CHARGING -> ChargingState.NotCharging
        else -> ChargingState.Unknown
      }
    return BatteryStatus(level.toDouble() / scale, state, power.isPowerSaveMode)
  }

  override val capabilities =
    BatteryCapabilities(
      supported = true,
      hasChargingTime = false,
      hasDischargingTime = false,
      hasLowPowerMode = true,
      hasChargingState = true,
    )
  override val status get() = read(checkNotNull(context.registerReceiver(null, filter)))
  override val readings =
    callbackFlow {
      val receiver =
        object : BroadcastReceiver() {
          override fun onReceive(
            context: Context,
            intent: Intent,
          ) {
            if (intent.action == Intent.ACTION_BATTERY_CHANGED) trySend(read(intent)) else trySend(status)
          }
        }
      context.registerReceiver(receiver, IntentFilter(filter).apply { addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED) })
      awaitClose { context.unregisterReceiver(receiver) }
    }.distinctUntilChanged()
}

class AndroidNetwork(
  context: Context,
) : NetworkProvider {
  private val manager = requireNotNull(context.getSystemService(ConnectivityManager::class.java))
  override val capabilities =
    dev.molecule.NetworkCapabilities(
      supported = true,
      canDetectConnectionType = true,
      canDetectCellularGeneration = false,
      canEstimateSpeed = true,
      canDetectMetered = true,
    )
  override val status: NetworkStatus
    get() {
      val capabilities = manager.getNetworkCapabilities(manager.activeNetwork) ?: return NetworkStatus(false, ConnectionType.None)
      val kind =
        when {
          capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> ConnectionType.Vpn
          capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> ConnectionType.Wifi
          capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> ConnectionType.Cellular
          capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> ConnectionType.Ethernet
          capabilities.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH) -> ConnectionType.Bluetooth
          else -> ConnectionType.Other
        }
      return NetworkStatus(
        capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED),
        kind,
        manager.isActiveNetworkMetered,
        capabilities.linkDownstreamBandwidthKbps,
        capabilities.linkUpstreamBandwidthKbps,
        manager.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED,
      )
    }
  override val readings =
    callbackFlow {
      val callback =
        object : ConnectivityManager.NetworkCallback() {
          override fun onCapabilitiesChanged(
            network: Network,
            networkCapabilities: NetworkCapabilities,
          ) {
            trySend(status)
          }

          override fun onLost(network: Network) {
            trySend(status)
          }
        }
      manager.registerDefaultNetworkCallback(callback)
      trySend(status)
      awaitClose { manager.unregisterNetworkCallback(callback) }
    }.distinctUntilChanged()
}

class AndroidHaptics(
  context: Context,
) : HapticsProvider {
  private val motor = context.getSystemService(Vibrator::class.java)
  override val supported get() = motor?.hasVibrator() == true

  override fun playPattern(pattern: List<Haptic>) {
    val vibrator = motor ?: return
    val active = pattern.filter { it.durationMillis > 0 }
    if (!supported || active.none { it is Haptic.Impact }) return
    require(pattern.all { it.durationMillis >= 0 })
    val times = active.map { it.durationMillis }.toLongArray()
    val amplitudes = active.map { if (it is Haptic.Impact) it.style.amplitude else 0 }.toIntArray()
    vibrator.vibrate(VibrationEffect.createWaveform(times, amplitudes, -1))
  }
}
