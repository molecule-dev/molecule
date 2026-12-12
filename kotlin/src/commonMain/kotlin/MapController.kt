package dev.molecule
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.IntSize
import kotlin.math.PI
import kotlin.math.atan
import kotlin.math.floor
import kotlin.math.log2
import kotlin.math.sinh

data class GeoBounds(
  val sw: GeoPoint,
  val ne: GeoPoint,
) {
  init {
    require(sw.latitude <= ne.latitude)
  }

  fun contains(point: GeoPoint): Boolean {
    val longitude =
      if (sw.longitude <= ne.longitude) {
        point.longitude in sw.longitude..ne.longitude
      } else {
        point.longitude >= sw.longitude || point.longitude <= ne.longitude
      }
    return longitude && point.latitude in sw.latitude..ne.latitude
  }
}

data class MapPin(
  val id: String,
  val marker: Marker,
  val popup: String? = null,
) {
  init {
    require(id.isNotBlank())
  }
}

sealed interface MapEvent {
  data class Moved(
    val viewport: Viewport,
  ) : MapEvent

  data class Resized(
    val size: IntSize,
  ) : MapEvent

  data class Selected(
    val pin: MapPin,
  ) : MapEvent

  data class Clicked(
    val point: GeoPoint,
  ) : MapEvent
}

fun interface MapProvider {
  fun createMap(viewport: Viewport): MapController
}

val mapKey = Key<MapProvider>("maps")
val composeMaps = MapProvider { MapController(it) }

class MapController(
  initial: Viewport,
) {
  private var current by mutableStateOf(initial)
  val viewport get() = current
  var size by mutableStateOf(IntSize.Zero)
    private set
  var popup by mutableStateOf<MapPin?>(null)
    private set
  private val pins = mutableStateMapOf<String, MapPin>()
  private val layers = mutableStateMapOf<String, MapShape>()
  private val listeners = mutableSetOf<(MapEvent) -> Unit>()
  private var destroyed = false
  val markers get() = pins.values.toList()
  val shapes get() = layers.values.toList()

  fun on(listener: (MapEvent) -> Unit): () -> Unit {
    check(!destroyed)
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  fun onMarkerClick(
    id: String,
    handler: (MapPin) -> Unit,
  ) = on { if (it is MapEvent.Selected && it.pin.id == id)handler(it.pin) }

  private fun emit(event: MapEvent) = listeners.toList().forEach { it(event) }

  fun resize(next: IntSize) {
    check(!destroyed)
    require(next.width > 0 && next.height > 0)
    if (size != next) {
      size = next
      emit(MapEvent.Resized(next))
    }
  }

  fun setViewport(next: Viewport) {
    check(!destroyed)
    if (viewport != next) {
      current = next
      emit(MapEvent.Moved(next))
    }
  }

  private val center get() = Offset(size.width / 2f, size.height / 2f)

  fun project(point: GeoPoint) = center + viewport.project(point)

  fun unproject(pixel: Offset) = viewport.unproject(pixel - center)

  fun fitBounds(
    bounds: GeoBounds,
    padding: Double = 0.0,
  ) {
    require(padding >= 0 && 2 * padding < minOf(size.width, size.height))
    val width = (bounds.ne.x - bounds.sw.x).let { if (it < 0)it + 1 else it }
    val height = bounds.sw.y - bounds.ne.y
    val x = bounds.sw.x + width / 2
    val y = bounds.ne.y + height / 2
    val lat = atan(sinh(PI * (1 - 2 * y))) * 180 / PI
    val lon = (x - floor(x)) * 360 - 180
    val scale = minOf((size.width - 2 * padding) / width, (size.height - 2 * padding) / height)
    setViewport(Viewport(GeoPoint(lat, lon), log2(scale / 256).coerceIn(0.0, 22.0)))
  }

  fun getBounds(): GeoBounds {
    val lower = unproject(Offset(0f, size.height.toFloat()))
    val upper = unproject(Offset(size.width.toFloat(), 0f))
    return if (size.width >= viewport.scale) {
      GeoBounds(lower.copy(longitude = -180.0), upper.copy(longitude = 180.0))
    } else {
      GeoBounds(lower, upper)
    }
  }

  fun addMarker(pin: MapPin) {
    check(!destroyed && pin.id !in pins)
    pins[pin.id] = pin
  }

  fun updateMarker(pin: MapPin) {
    check(!destroyed && pin.id in pins)
    pins[pin.id] = pin
    if (popup?.id == pin.id)popup = pin.takeIf { it.popup != null }
  }

  fun removeMarker(id: String) {
    pins.remove(id)
    if (popup?.id == id)closePopups()
  }

  fun clearMarkers() {
    pins.clear()
    closePopups()
  }

  fun addShape(shape: MapShape) {
    check(!destroyed && shape.id !in layers)
    layers[shape.id] = shape.copy(points = shape.points.toList())
  }

  fun removeShape(id: String) {
    layers.remove(id)
  }

  fun click(point: GeoPoint) {
    check(!destroyed)
    closePopups()
    emit(MapEvent.Clicked(point))
  }

  fun select(id: String) {
    check(!destroyed)
    val pin = pins.getValue(id)
    popup = pin.takeIf { it.popup != null }
    emit(MapEvent.Selected(pin))
  }

  fun closePopups() {
    popup = null
  }

  fun flyTo(
    target: GeoPoint,
    zoom: Double = viewport.zoom,
  ) {
    setViewport(Viewport(target, zoom))
  }

  fun openPopup(
    id: String,
    point: GeoPoint,
    content: String,
  ) {
    check(!destroyed)
    popup = MapPin(id, Marker(point, content), content)
  }

  fun destroy() {
    destroyed = true
    clearMarkers()
    layers.clear()
    listeners.clear()
  }
}

fun calculateGeoCenter(points: List<GeoPoint>): GeoPoint {
  require(points.isNotEmpty()) { "Cannot compute center of empty coordinate list" }
  return GeoPoint(
    latitude = points.map { it.latitude }.average(),
    longitude = points.map { it.longitude }.average(),
  )
}

fun calculateGeoBounds(points: List<GeoPoint>): GeoBounds {
  require(points.isNotEmpty()) { "Cannot compute bounds of empty coordinate list" }
  val minLat = points.minOf { it.latitude }
  val maxLat = points.maxOf { it.latitude }
  val minLon = points.minOf { it.longitude }
  val maxLon = points.maxOf { it.longitude }
  return GeoBounds(GeoPoint(minLat, minLon), GeoPoint(maxLat, maxLon))
}

fun isWithinGeoBounds(
  point: GeoPoint,
  bounds: GeoBounds,
): Boolean = bounds.contains(point)

val defaultMapStyles: Map<String, String> =
  mapOf(
    "streets" to "mapbox://styles/mapbox/streets-v12",
    "outdoors" to "mapbox://styles/mapbox/outdoors-v12",
    "light" to "mapbox://styles/mapbox/light-v11",
    "dark" to "mapbox://styles/mapbox/dark-v11",
    "satellite" to "mapbox://styles/mapbox/satellite-v9",
    "satelliteStreets" to "mapbox://styles/mapbox/satellite-streets-v12",
    "navigationDay" to "mapbox://styles/mapbox/navigation-day-v1",
    "navigationNight" to "mapbox://styles/mapbox/navigation-night-v1",
  )
