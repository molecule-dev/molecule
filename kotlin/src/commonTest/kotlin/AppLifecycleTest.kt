package dev.molecule
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class AppLifecycleTest {
  @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
  @Test
  fun deviceEventsTransitionsUnsubscribeAndDisposalAreBoundToHost() =
    runTest {
      val registry = Registry()
      val battery = MutableStateFlow(BatteryStatus(0.9, ChargingState.Full))
      val net = MutableStateFlow(NetworkStatus(false, ConnectionType.None))
      registry.bond(
        NativeServices.battery,
        object : BatteryProvider {
          override val status get() = battery.value
          override val readings = battery
        },
      )
      registry.bond(
        NativeServices.network,
        object : NetworkProvider {
          override val status get() = net.value
          override val readings = net
        },
      )
      val lifecycle = AppLifecycle(registry, backgroundScope, AppState.Active, LaunchInfo(true, "app://home")) { 41L }
      registry.bond(lifecycleKey, lifecycle)
      val provider = registry.getProvider(lifecycleKey)
      lifecycle.observeDevices()
      val events = mutableListOf<AppStateChange>()
      val levels = mutableListOf<Double>()
      val connected = mutableListOf<Boolean>()
      val remove = provider.onAppStateChange { events.add(it) }
      provider.onBatteryChange { levels.add(it.level) }
      provider.onNetworkChange { connected.add(it.connected) }
      runCurrent()
      lifecycle.transition(AppState.Active)
      lifecycle.transition(AppState.Inactive)
      remove()
      lifecycle.transition(AppState.Background)
      assertEquals(listOf(AppStateChange(AppState.Active, AppState.Inactive, 41L)), events)
      assertEquals(AppState.Background, provider.state)
      battery.value = BatteryStatus(0.4, ChargingState.Discharging)
      net.value = NetworkStatus(true, ConnectionType.Wifi)
      runCurrent()
      assertEquals(listOf(0.4), levels)
      assertEquals(listOf(true), connected)
      assertEquals(battery.value, provider.battery)
      assertEquals(net.value, provider.network)
      assertEquals("app://home", provider.launchInfo?.url)
      var closed = 0
      lifecycle.onClose { closed++ }
      provider.close()
      provider.close()
      runCurrent()
      assertEquals(1, closed)
      assertEquals(0, net.subscriptionCount.value)
      assertEquals(0, battery.subscriptionCount.value)
      assertFailsWith<IllegalStateException> { provider.onAppStateChange {} }
    }
}
