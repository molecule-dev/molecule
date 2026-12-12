package dev.molecule

import androidx.compose.ui.geometry.Offset
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MapDrawingTest {
  private val center = GeoPoint(0.0, 0.0)
  private val east = GeoPoint(0.0, 1.0)
  private val north = GeoPoint(1.0, 0.0)

  @Test fun polygonRingClosesExactlyOnceAndEmitsLongitudeFirst() {
    val triangle = listOf(center, east, north)
    assertNull(closeRing(triangle.take(2)))
    val closed = assertNotNull(closeRing(triangle))
    assertEquals(triangle + center, closed)
    assertEquals(closed, closeRing(closed))
    val feature = MapShape("triangle", DrawingTool.Polygon, triangle).geoJson()
    val points =
      feature
        .getValue("geometry")
        .jsonObject
        .getValue("coordinates")
        .jsonArray
        .single()
        .jsonArray
    assertEquals(4, points.size)
    assertEquals(points.first(), points.last())
    assertEquals(listOf(1.0, 0.0), points[1].jsonArray.map { it.jsonPrimitive.double })
  }

  @Test fun greatCircleDistancesStayFiniteAcrossTheAntimeridian() {
    assertEquals(111319.49, distanceMeters(center, east), 0.01)
    assertEquals(222638.98, distanceMeters(GeoPoint(0.0, 179.0), GeoPoint(0.0, -179.0)), 0.01)
    assertTrue(distanceMeters(center, GeoPoint(0.0, 180.0)).isFinite())
    val circle = MapShape("radius", DrawingTool.Circle, listOf(center, east))
    assertEquals(distanceMeters(center, east), circle.radiusMeters)
    assertTrue("radiusMeters" in circle.geoJson().getValue("properties").jsonObject)
  }

  @Test fun draftsAreCancelableAndReversedDragBoundsSelectOnlyMatchingShapes() {
    val snapshots = mutableListOf<List<MapShape>>()
    val drawing = MapDrawing { snapshots.add(it) }
    drawing.activate(DrawingTool.Polygon)
    drawing.append(center)
    drawing.append(north)
    assertFalse(drawing.finish())
    drawing.cancel()
    assertTrue(snapshots.isEmpty())
    drawing.activate(DrawingTool.Pin)
    drawing.append(center)
    drawing.activate(DrawingTool.Line)
    drawing.append(east)
    drawing.append(north)
    assertTrue(drawing.finish())
    drawing.activate(DrawingTool.Select)
    drawing.select(Viewport(center, 10.0), Offset(5f, 5f), Offset(-5f, -5f))
    assertEquals(setOf("shape-1"), drawing.selection)
    drawing.deleteSelected()
    assertEquals(DrawingTool.Line, drawing.shapes.single().kind)
    assertEquals(listOf(1, 2, 1), snapshots.map { it.size })
    assertTrue(drawing.selection.isEmpty())
  }
}
