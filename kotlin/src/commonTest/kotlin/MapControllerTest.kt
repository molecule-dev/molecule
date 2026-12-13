package dev.molecule
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.IntSize
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MapControllerTest {
  private val origin = GeoPoint(0.0, 0.0)

  @Test fun fittingPreservesPaddingAcrossTheAntimeridian() {
    val map = composeMaps.createMap(Viewport(origin, 0.0))
    val bounds = GeoBounds(GeoPoint(-8.0, 170.0), GeoPoint(8.0, -170.0))
    val events = mutableListOf<MapEvent>()
    val stop = map.on { events.add(it) }
    map.resize(IntSize(500, 500))
    assertTrue(map.getBounds().contains(origin))
    assertTrue(map.getBounds().contains(GeoPoint(20.0, 179.0)))
    assertFailsWith<IllegalArgumentException> { map.fitBounds(bounds, 250.0) }
    map.fitBounds(bounds, 50.0)
    assertEquals(-180.0, map.viewport.center.longitude, 0.00001)
    assertEquals(50f, map.project(bounds.sw).x, 0.001f)
    assertEquals(450f, map.project(bounds.ne).x, 0.001f)
    assertTrue(map.getBounds().contains(bounds.sw))
    assertTrue(map.getBounds().contains(bounds.ne))
    assertFalse(map.getBounds().contains(origin))
    assertEquals(map.viewport.center, map.unproject(Offset(250f, 250f)))
    assertEquals(listOf<MapEvent>(MapEvent.Resized(map.size), MapEvent.Moved(map.viewport)), events)
    stop()
    map.fitBounds(GeoBounds(origin, origin))
    assertEquals(22.0, map.viewport.zoom)
    assertEquals(2, events.size)
  }

  @Test fun mapManagesLayersCallbacksAndPopupLifetime() {
    val map = composeMaps.createMap(Viewport(origin, 1.0))
    val pin = MapPin("a", Marker(origin, "Home"), "Address")
    map.addMarker(pin)
    assertFailsWith<IllegalStateException> { map.addMarker(pin) }
    val clicks = mutableListOf<String>()
    val stop = map.onMarkerClick(pin.id) { clicks.add(it.marker.title) }
    map.select(pin.id)
    assertEquals(pin, map.popup)
    map.updateMarker(pin.copy(popup = "New address"))
    assertEquals("New address", map.popup?.popup)
    stop()
    map.select(pin.id)
    assertEquals(listOf("Home"), clicks)
    map.click(origin)
    assertNull(map.popup)
    map.select(pin.id)
    map.removeMarker(pin.id)
    assertTrue(map.markers.isEmpty())
    assertNull(map.popup)
    val points = mutableListOf(origin, GeoPoint(1.0, 1.0))
    map.addShape(MapShape("path", DrawingTool.Line, points))
    points.clear()
    assertEquals(
      2,
      map.shapes
        .single()
        .points.size,
    )
    map.removeShape("path")
    assertTrue(map.shapes.isEmpty())
    map.addMarker(pin)
    map.destroy()
    assertTrue(map.markers.isEmpty())
    assertFailsWith<IllegalStateException> { map.addMarker(pin) }
  }
}
