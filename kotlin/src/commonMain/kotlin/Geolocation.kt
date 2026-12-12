package dev.molecule
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

enum class LocationPermission { Granted, Denied, Prompt }

enum class LocationFailure { PermissionDenied, PositionUnavailable, Timeout, Unknown }

class PositionException(
  val code: LocationFailure,
  override val message: String = code.name,
) : Exception(message)

data class Position(
  val point: GeoPoint,
  val accuracy: Double,
  val timestamp: Long,
  val altitude: Double? = null,
  val altitudeAccuracy: Double? = null,
  val heading: Double? = null,
  val speed: Double? = null,
) {
  init {
    require(accuracy.isFinite() && accuracy >= 0)
  }
}

data class PositionOptions(
  val enableHighAccuracy: Boolean = false,
  val maximumAge: Int = 0,
  val timeout: Int = 30000,
  val distanceFilter: Double = 0.0,
) {
  init {
    require(maximumAge >= 0 && timeout >= 0 && distanceFilter.isFinite() && distanceFilter >= 0)
  }
}

fun toRadians(degrees: Double): Double = degrees * (kotlin.math.PI / 180.0)

fun haversineDistance(
  first: GeoPoint,
  last: GeoPoint,
) = distanceMeters(first, last) * (6371000.0 / 6378137.0)

interface GeolocationProvider {
  suspend fun checkPermission(): LocationPermission

  suspend fun requestPermission(): LocationPermission {
    try {
      getCurrentPosition(PositionOptions(timeout = 5000))
      return LocationPermission.Granted
    } catch (failure: PositionException) {
      return if (failure.code == LocationFailure.PermissionDenied)LocationPermission.Denied else checkPermission()
    }
  }

  suspend fun getCurrentPosition(options: PositionOptions = PositionOptions()) = positions(options).first()

  fun watchPosition(
    onSuccess: (Position) -> Unit,
    onError: (PositionException) -> Unit = {
    },
    options: PositionOptions = PositionOptions(),
  ): String

  fun clearWatch(id: String)

  fun calculateDistance(
    first: GeoPoint,
    last: GeoPoint,
  ) = haversineDistance(first, last)
}

val geolocationKey = Key<GeolocationProvider>("geolocation")

fun GeolocationProvider.positions(options: PositionOptions = PositionOptions()) =
  callbackFlow<Position> {
    var last: Position? = null
    val watcher =
      watchPosition({ value ->
        val previous = last
        if (previous == null || calculateDistance(previous.point, value.point) >= options.distanceFilter) {
          if (trySend(value).isSuccess)last = value
        }
      }, { close(it) }, options)
    awaitClose { clearWatch(watcher) }
  }

internal fun decodePosition(payload: String): Position {
  val obj = Json.parseToJsonElement(payload).jsonObject

  fun number(name: String) = obj[name]?.jsonPrimitive?.doubleOrNull?.takeIf { it.isFinite() }
  return Position(
    GeoPoint(requireNotNull(number("latitude")), requireNotNull(number("longitude"))),
    requireNotNull(number("accuracy")),
    requireNotNull(number("timestamp")).toLong(),
    number("altitude"),
    number("altitudeAccuracy"),
    number("heading"),
    number("speed"),
  )
}
