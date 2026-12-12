@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.coroutines.await
import kotlin.js.Promise

@JsFun(
  """() => {
 if (!navigator.geolocation) return Promise.resolve('denied');
 if (!navigator.permissions) return Promise.resolve('prompt');
 return navigator.permissions.query({name:'geolocation'}).then(p=>p.state).catch(()=> 'prompt');
}""",
)
private external fun permissionState(): Promise<JsString>

@JsFun(
  """(onFix, onFailure, enableHighAccuracy, maximumAge, timeout) => {
 if (!navigator.geolocation) {onFailure(2);return -1;}
 try {
 return navigator.geolocation.watchPosition(p => {
 const {latitude,longitude,accuracy,altitude,altitudeAccuracy,heading,speed} = p.coords;
 onFix(JSON.stringify({latitude,longitude,accuracy,altitude,altitudeAccuracy,heading,speed,timestamp:p.timestamp}));
 },e=>onFailure(e.code),{enableHighAccuracy,maximumAge,timeout});
 } catch(e) {onFailure(e.name === 'SecurityError'?1:2);return -1;}
}""",
)
private external fun observePosition(
  success: (String) -> Unit,
  failure: (Int) -> Unit,
  accurate: Boolean,
  maxAge: Int,
  timeout: Int,
): Int

@JsFun("id => navigator.geolocation?.clearWatch(id)")
private external fun stopPosition(id: Int)

object WebLocation : GeolocationProvider {
  override suspend fun checkPermission() =
    when (permissionState().await<JsString>().toString()) {
      "granted" -> LocationPermission.Granted
      "denied" -> LocationPermission.Denied
      else -> LocationPermission.Prompt
    }

  override fun watchPosition(
    onSuccess: (Position) -> Unit,
    onError: (PositionException) -> Unit,
    options: PositionOptions,
  ): String {
    var last: Position? = null
    return observePosition({ payload ->
      val fix =
        try {
          decodePosition(payload)
        } catch (_: IllegalArgumentException) {
          null
        }
      if (fix == null) {
        onError(PositionException(LocationFailure.PositionUnavailable))
      } else {
        val previous = last
        if (previous == null || calculateDistance(previous.point, fix.point) >= options.distanceFilter) {
          last = fix
          onSuccess(fix)
        }
      }
    }, { code ->
      val reason =
        when (code) {
          1 -> LocationFailure.PermissionDenied
          2 -> LocationFailure.PositionUnavailable
          3 -> LocationFailure.Timeout
          else -> LocationFailure.Unknown
        }
      onError(PositionException(reason))
    }, options.enableHighAccuracy, options.maximumAge, options.timeout).toString()
  }

  override fun clearWatch(id: String) {
    id.toIntOrNull()?.takeIf { it >= 0 }?.let { stopPosition(it) }
  }
}
