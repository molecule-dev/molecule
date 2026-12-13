package dev.molecule
import android.Manifest.permission.ACCESS_COARSE_LOCATION
import android.Manifest.permission.ACCESS_FINE_LOCATION
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.UUID

/** Foreground location only. Permission prompts must be initiated by the caller. */
class AndroidLocation(
  private val activity: ComponentActivity,
) : GeolocationProvider,
  DefaultLifecycleObserver {
  private val handler = Handler(Looper.getMainLooper())
  private val manager = activity.getSystemService(LocationManager::class.java)
  private val watches = mutableMapOf<String, Watch>()
  private var requested = false
  private var waiting: CompletableDeferred<LocationPermission>? = null
  private val permission =
    activity.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
      requested = true
      val result = waiting
      waiting = null
      result?.complete(currentPermission())
    }

  init {
    activity.lifecycle.addObserver(this)
  }

  private fun allowed(name: String) = activity.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED

  private fun currentPermission() =
    when {
      allowed(ACCESS_COARSE_LOCATION) || allowed(ACCESS_FINE_LOCATION) -> LocationPermission.Granted
      requested -> LocationPermission.Denied
      else -> LocationPermission.Prompt
    }

  override suspend fun checkPermission() = withContext(Dispatchers.Main.immediate) { currentPermission() }

  override suspend fun requestPermission(): LocationPermission =
    withContext(Dispatchers.Main.immediate) {
      if (currentPermission() == LocationPermission.Granted) return@withContext LocationPermission.Granted
      waiting?.let { return@withContext it.await() }
      val request = CompletableDeferred<LocationPermission>()
      waiting = request
      try {
        permission.launch(arrayOf(ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION))
      } catch (failure: Exception) {
        waiting = null
        throw failure
      }
      request.await()
    }

  override fun onStop(owner: LifecycleOwner) {
    watches.values.toList().forEach { it.fail(LocationFailure.PositionUnavailable) }
  }

  override fun onDestroy(owner: LifecycleOwner) {
    waiting?.cancel()
    waiting = null
    activity.lifecycle.removeObserver(this)
  }

  override fun watchPosition(
    onSuccess: (Position) -> Unit,
    onError: (PositionException) -> Unit,
    options: PositionOptions,
  ): String {
    val id = UUID.randomUUID().toString()
    handler.post {
      val watch = Watch(id, onSuccess, onError, options)
      watches[id] = watch
      watch.start()
    }
    return id
  }

  override fun clearWatch(id: String) {
    handler.post { watches.remove(id)?.stop() }
  }

  private inner class Watch(
    val id: String,
    val success: (Position) -> Unit,
    val failure: (PositionException) -> Unit,
    val options: PositionOptions,
  ) : LocationListener {
    private var previous: Position? = null
    private val timeout = Runnable { fail(LocationFailure.Timeout) }
    private val started = SystemClock.elapsedRealtimeNanos()

    fun stop() {
      handler.removeCallbacks(timeout)
      try {
        manager.removeUpdates(this)
      } catch (_: SecurityException) {
        // Permission was revoked while this observer was active.
      }
    }

    fun fail(code: LocationFailure) {
      if (watches.remove(id) == null) return
      stop()
      failure(PositionException(code))
    }

    fun start() {
      if (currentPermission() != LocationPermission.Granted) return fail(LocationFailure.PermissionDenied)
      if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return fail(LocationFailure.PositionUnavailable)
      try {
        val providers =
          buildList {
            if (allowed(ACCESS_FINE_LOCATION)) add(LocationManager.GPS_PROVIDER)
            add(LocationManager.NETWORK_PROVIDER)
          }.filter { manager.isProviderEnabled(it) }
        val provider =
          (if (options.enableHighAccuracy) providers.firstOrNull() else providers.lastOrNull())
            ?: return fail(LocationFailure.PositionUnavailable)
        manager.requestLocationUpdates(provider, 0L, options.distanceFilter.toFloat(), this, Looper.getMainLooper())
        handler.postDelayed(timeout, options.timeout.toLong())
        if (options.maximumAge > 0) manager.getLastKnownLocation(provider)?.let { onLocationChanged(it) }
      } catch (_: SecurityException) {
        fail(LocationFailure.PermissionDenied)
      } catch (_: IllegalArgumentException) {
        fail(LocationFailure.PositionUnavailable)
      }
    }

    override fun onLocationChanged(location: Location) {
      if (watches[id] !== this || !location.hasAccuracy()) return
      if (location.elapsedRealtimeNanos < started &&
        (options.maximumAge == 0 || SystemClock.elapsedRealtimeNanos() - location.elapsedRealtimeNanos > options.maximumAge * 1000000L)
      ) {
        return
      }
      val fix =
        Position(
          GeoPoint(location.latitude, location.longitude),
          location.accuracy.toDouble(),
          location.time,
          location.altitude.takeIf { location.hasAltitude() },
          location.verticalAccuracyMeters.toDouble().takeIf { location.hasVerticalAccuracy() },
          location.bearing.toDouble().takeIf { location.hasBearing() },
          location.speed.toDouble().takeIf { location.hasSpeed() },
        )
      val last = previous
      if (last != null && (fix.timestamp <= last.timestamp || calculateDistance(last.point, fix.point) < options.distanceFilter)) return
      handler.removeCallbacks(timeout)
      previous = fix
      success(fix)
    }

    override fun onProviderDisabled(provider: String) {
      fail(LocationFailure.PositionUnavailable)
    }

    override fun onProviderEnabled(provider: String) = Unit

    @Deprecated("Legacy Android location callback")
    override fun onStatusChanged(
      provider: String?,
      status: Int,
      extras: Bundle?,
    ) = Unit
  }
}
