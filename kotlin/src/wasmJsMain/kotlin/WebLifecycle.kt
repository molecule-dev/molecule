@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.browser.window
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.w3c.dom.Window
import org.w3c.dom.events.Event
import org.w3c.dom.events.EventTarget

@JsFun("host=>host.document.visibilityState==='visible'")
private external fun visible(host: Window): Boolean

fun browserLifecycle(
  registry: Registry,
  host: Window = window,
): AppLifecycle {
  val scope = MainScope()

  fun state() = if (visible(host)) AppState.Active else AppState.Background
  val lifecycle = AppLifecycle(registry, scope, state(), LaunchInfo(true, host.location.href))
  lifecycle.onClose { scope.cancel() }

  fun listen(
    target: EventTarget,
    type: String,
    action: () -> Unit,
  ) {
    val listener: (Event) -> Unit = { action() }
    target.addEventListener(type, listener)
    lifecycle.onClose { target.removeEventListener(type, listener) }
  }
  listen(host.document, "visibilitychange") { lifecycle.transition(state()) }
  listen(host, "hashchange") { lifecycle.openUrl(host.location.href) }
  listen(host, "memorypressure") { lifecycle.warnMemory() }
  listen(host, "pagehide") { lifecycle.transition(AppState.Background) }
  listen(host, "pageshow") { lifecycle.transition(state()) }
  listen(host, "beforeunload") { lifecycle.terminate() }
  lifecycle.observeDevices()
  if (registry.get(NativeServices.battery) == null) {
    scope.launch {
      WebBattery.open()?.let {
        registry.bond(NativeServices.battery, it)
        lifecycle.observeDevices()
      }
    }
  }
  return lifecycle
}
