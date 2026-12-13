@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.browser.document
import org.w3c.dom.HTMLIFrameElement
import org.w3c.dom.events.Event
import kotlin.test.Test
import kotlin.test.assertEquals

class WebLifecycleTest {
  @Test fun visibilityUrlMemoryAndTerminationListenersDetachTogether() {
    // A beforeunload event on Karma's own window terminates the entire test run.
    val frame = document.createElement("iframe") as HTMLIFrameElement
    requireNotNull(document.body).appendChild(frame)
    try {
      val window = requireNotNull(frame.contentWindow)
      val registry = Registry()
      installBrowserServices(registry, window)
      val lifecycle = registry.getProvider(lifecycleKey)
      val start = lifecycle.state
      assertEquals(window.location.href, lifecycle.launchInfo?.url)
      assertEquals(WebNetwork.status, lifecycle.network)
      val actions = mutableListOf<String>()
      lifecycle.onMemoryWarning { actions.add("memory") }
      lifecycle.onUrlOpen { actions.add(it) }
      lifecycle.onTerminate { actions.add("end") }

      fun fire() {
        window.dispatchEvent(Event("memorypressure"))
        window.dispatchEvent(Event("hashchange"))
        window.dispatchEvent(Event("beforeunload"))
      }
      window.dispatchEvent(Event("pagehide"))
      assertEquals(AppState.Background, lifecycle.state)
      window.dispatchEvent(Event("pageshow"))
      assertEquals(start, lifecycle.state)
      fire()
      lifecycle.close()
      fire()
      assertEquals(listOf("memory", window.location.href, "end"), actions)
    } finally {
      frame.remove()
    }
  }
}
