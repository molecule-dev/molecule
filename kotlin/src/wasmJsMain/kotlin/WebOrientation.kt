@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

import kotlinx.browser.window
import kotlinx.coroutines.await
import org.w3c.dom.Window
import kotlin.js.Promise

@JsFun("w=>w.screen.orientation?.type || ''")
private external fun orientationName(w: Window): String

@JsFun("w=>w.screen.orientation?.angle || 0")
private external fun rotationAngle(w: Window): Int

@JsFun("w=>typeof w.screen.orientation?.lock==='function' && typeof w.screen.orientation?.unlock==='function'")
private external fun supportsLock(w: Window): Boolean

@JsFun("(w,type)=>w.screen.orientation.lock(type).then(()=>1)")
private external fun requestLock(
  w: Window,
  type: String,
): Promise<JsNumber>

@JsFun("w=>w.screen.orientation.unlock()")
private external fun releaseLock(w: Window)

@JsFun(
  """(w,fn)=>{
 const target=w.screen.orientation || w
 const name=target===w?'resize':'change'
 target.addEventListener(name,fn)
 return ()=>target.removeEventListener(name,fn)
}""",
)
private external fun watchScreen(
  w: Window,
  fn: () -> Unit,
): () -> Unit

class WebOrientation(
  private val host: Window = window,
) : ObservableOrientation() {
  override val dimensions get() = ScreenSize(host.screen.width, host.screen.height, host.devicePixelRatio)
  override val capabilities get() =
    OrientationSupport(
      orientationName(host).isNotBlank(),
      if (supportsLock(host)) ScreenLock.entries.toSet() else emptySet(),
      true,
    )

  override val position: ScreenPosition get() {
    val value = orientationName(host)
    val orientation =
      ScreenLock.entries.firstOrNull {
        it.wire == value
      } ?: if (host.innerWidth > host.innerHeight) ScreenLock.Landscape else ScreenLock.Portrait
    return ScreenPosition(orientation, rotationAngle(host), requested)
  }

  override suspend fun lock(type: ScreenLock) {
    check(capabilities.canLock)
    requestLock(host, type.wire).await<JsNumber>()
    requested = type
  }

  override suspend fun unlock() {
    if (requested != null) releaseLock(host)
    requested = null
  }

  override fun observe(changed: () -> Unit) = watchScreen(host, changed)
}
