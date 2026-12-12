@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.browser.window
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive

@JsFun(
  """()=>JSON.stringify([navigator.hardwareConcurrency||1,navigator.deviceMemory,navigator.maxTouchPoints||0,
 ...(()=>{
 try{
 const canvas=document.createElement('canvas')
 const gl=canvas.getContext('webgl')||canvas.getContext('experimental-webgl')
 if(!gl)return [false,null]
 const info=gl.getExtension('WEBGL_debug_renderer_info')
 const renderer=info?gl.getParameter(info.UNMASKED_RENDERER_WEBGL):null
 gl.getExtension('WEBGL_lose_context')?.loseContext()
 return [true,renderer]
 }catch{return [false,null]}
 })()])""",
)
private external fun hardwareSnapshot(): String

@JsFun(
  """()=>{
 const n=navigator,w=window,d=document
 const properties={
 ServiceWorker:'serviceWorker' in n,
 PushNotifications:'serviceWorker' in n&&'PushManager' in w,
 WebShare:'share' in n,Geolocation:'geolocation' in n,MediaDevices:'mediaDevices' in n,
 Bluetooth:'bluetooth' in n,Nfc:'NDEFReader' in w,Vibration:'vibrate' in n,
 WebUSB:'usb' in n,WebSerial:'serial' in n,WebAuthn:'credentials' in n&&'PublicKeyCredential' in w,
 IndexedDB:'indexedDB' in w,LocalStorage:'localStorage' in w,WebSocket:'WebSocket' in w,
 Fullscreen:'fullscreenEnabled' in d||'webkitFullscreenEnabled' in d,PictureInPicture:'pictureInPictureEnabled' in d,
 Crypto:'crypto' in w&&'subtle' in w.crypto,Clipboard:'clipboard' in n
 }
 return Object.keys(properties).filter(key=>properties[key]).join(',')
}""",
)
private external fun supportedFeatures(): String

@JsFun("()=>!!(screen.orientation?.type?.includes('portrait') || innerHeight>innerWidth)")
private external fun portrait(): Boolean

@JsFun("()=>!!(window.matchMedia('(display-mode: standalone)').matches || navigator.standalone===true)")
private external fun installed(): Boolean

@JsFun("()=>('ontouchstart' in window || navigator.maxTouchPoints>0)")
private external fun touch(): Boolean

@JsFun("()=>JSON.stringify(navigator.languages||[navigator.language||'en'])")
private external fun preferredLanguages(): String

private fun readHardware(): HardwareInfo {
  val values = Json.parseToJsonElement(hardwareSnapshot()).jsonArray
  return HardwareInfo(
    values[0].jsonPrimitive.int,
    values[1].jsonPrimitive.doubleOrNull,
    values[2].jsonPrimitive.int,
    values[3].jsonPrimitive.content == "true",
    values[4].jsonPrimitive.contentOrNull,
  )
}

class WebDeviceInfo : DeviceProvider {
  private var cachedDevice: DeviceInfo? = null
  private var cachedHardware: HardwareInfo? = null
  private var cachedFeatures: Set<DeviceFeature>? = null
  override val device get() = cachedDevice ?: parseUserAgent(userAgent, touch()).also { cachedDevice = it }
  override val hardware get() = cachedHardware ?: readHardware().also { cachedHardware = it }
  override val features get() =
    cachedFeatures
      ?: supportedFeatures()
        .split(',')
        .filter { it.isNotEmpty() }
        .map { DeviceFeature.valueOf(it) }
        .toSet()
        .also { cachedFeatures = it }
  override val screen get() =
    with(window.screen) {
      ScreenInfo(
        width,
        height,
        availWidth,
        availHeight,
        window.devicePixelRatio,
        colorDepth,
        if (portrait())ScreenOrientation.Portrait else ScreenOrientation.Landscape,
        window.matchMedia("(prefers-color-scheme: dark)").matches,
      )
    }
  override val userAgent get() = window.navigator.userAgent
  override val platform get() = window.navigator.platform.ifBlank { "unknown" }
  override val language get() = window.navigator.language.ifBlank { "en" }
  override val languages get() = Json.parseToJsonElement(preferredLanguages()).jsonArray.map { it.jsonPrimitive.content }
  override val online get() = window.navigator.onLine
  override val standalone get() = installed()

  override fun refresh() {
    cachedDevice = null
    cachedFeatures = null
    cachedHardware = null
  }
}
