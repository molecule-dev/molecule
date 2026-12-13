package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.PI
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

fun distanceMeters(
  first: GeoPoint,
  last: GeoPoint,
): Double {
  val lat = sin((last.latitude - first.latitude) * PI / 360)
  val lon = sin((last.longitude - first.longitude) * PI / 360)
  val term = lat * lat + cos(first.latitude * PI / 180) * cos(last.latitude * PI / 180) * lon * lon
  return 2 * 6378137.0 * asin(sqrt(term.coerceIn(0.0, 1.0)))
}

fun closeRing(points: List<GeoPoint>): List<GeoPoint>? =
  when {
    points.size < 3 -> null
    points.first() == points.last() -> points.toList()
    else -> points + points.first()
  }

enum class DrawingTool { Select, Pin, Circle, Line, Polygon }

data class MapShape(
  val id: String,
  val kind: DrawingTool,
  val points: List<GeoPoint>,
) {
  init {
    require(id.isNotBlank())
    require(
      when (kind) {
        DrawingTool.Pin -> points.size == 1
        DrawingTool.Circle -> points.size == 2 && distanceMeters(points[0], points[1]) > 0
        DrawingTool.Line -> points.size >= 2
        DrawingTool.Polygon -> points.distinct().size >= 3
        DrawingTool.Select -> false
      },
    )
  }

  val radiusMeters get() = if (kind == DrawingTool.Circle) distanceMeters(points.first(), points.last()) else null

  fun geoJson(): JsonObject {
    fun pair(point: GeoPoint) =
      buildJsonArray {
        add(point.longitude)
        add(point.latitude)
      }
    return buildJsonObject {
      put("type", "Feature")
      put("id", id)
      put(
        "properties",
        buildJsonObject {
          put("kind", kind.name.lowercase())
          radiusMeters?.let { put("radiusMeters", it) }
        },
      )
      put(
        "geometry",
        buildJsonObject {
          when (kind) {
            DrawingTool.Line -> {
              put("type", "LineString")
              put("coordinates", buildJsonArray { points.forEach { add(pair(it)) } })
            }
            DrawingTool.Polygon -> {
              put("type", "Polygon")
              put("coordinates", buildJsonArray { add(buildJsonArray { requireNotNull(closeRing(points)).forEach { add(pair(it)) } }) })
            }
            else -> {
              put("type", "Point")
              put("coordinates", pair(points.first()))
            }
          }
        },
      )
    }
  }
}

class MapDrawing(
  initial: List<MapShape> = emptyList(),
  private val onTool: (DrawingTool) -> Unit = {},
  private val onChange: (List<MapShape>) -> Unit,
) {
  init {
    require(initial.map { it.id }.distinct().size == initial.size)
  }

  var shapes by mutableStateOf(initial.toList())
    private set
  var tool by mutableStateOf(DrawingTool.Select)
    private set
  var draft by mutableStateOf(emptyList<GeoPoint>())
    private set
  var selection by mutableStateOf(emptySet<String>())
    private set
  private var counter = 0

  fun activate(next: DrawingTool) {
    draft = emptyList()
    selection = emptySet()
    tool = next
    onTool(next)
  }

  fun append(point: GeoPoint) {
    if (tool == DrawingTool.Select) return
    if (draft.lastOrNull() == point) return
    draft = draft + point
    if (tool == DrawingTool.Pin || tool == DrawingTool.Circle && draft.size == 2) finish()
  }

  fun cancel() {
    draft = emptyList()
  }

  fun finish(): Boolean {
    val valid =
      when (tool) {
        DrawingTool.Select -> false
        DrawingTool.Pin -> draft.size == 1
        DrawingTool.Circle -> draft.size == 2 && distanceMeters(draft.first(), draft.last()) > 0
        DrawingTool.Line -> draft.size >= 2
        DrawingTool.Polygon -> draft.distinct().size >= 3
      }
    if (!valid) return false
    var id: String
    do {
      id = "shape-${++counter}"
    } while (shapes.any { it.id == id })
    shapes = shapes + MapShape(id, tool, draft)
    draft = emptyList()
    onChange(shapes)
    return true
  }

  fun select(
    viewport: Viewport,
    a: Offset,
    b: Offset,
  ) {
    val x = minOf(a.x, b.x)..maxOf(a.x, b.x)
    val y = minOf(a.y, b.y)..maxOf(a.y, b.y)
    selection =
      shapes
        .filter { shape ->
          shape.points.any { point ->
            val screen = viewport.project(point)
            screen.x in x && screen.y in y
          }
        }.map { it.id }
        .toSet()
  }

  fun deleteSelected() {
    if (selection.isEmpty()) return
    shapes = shapes.filterNot { it.id in selection }
    selection = emptySet()
    onChange(shapes)
  }
}

interface MapDrawingBackend {
  fun project(point: GeoPoint): Offset

  fun unproject(pixel: Offset): GeoPoint

  fun distanceMeters(
    a: GeoPoint,
    b: GeoPoint,
  ): Double = dev.molecule.distanceMeters(a, b)
}

object IdentityMapDrawingBackend : MapDrawingBackend {
  override fun project(point: GeoPoint): Offset = Offset(point.longitude.toFloat(), point.latitude.toFloat())

  override fun unproject(pixel: Offset): GeoPoint =
    GeoPoint(pixel.y.toDouble().coerceIn(-90.0, 90.0), pixel.x.toDouble().coerceIn(-180.0, 180.0))
}

fun pointInRect(
  point: Offset,
  a: Offset,
  b: Offset,
): Boolean {
  val minX = minOf(a.x, b.x)
  val maxX = maxOf(a.x, b.x)
  val minY = minOf(a.y, b.y)
  val maxY = maxOf(a.y, b.y)
  return point.x in minX..maxX && point.y in minY..maxY
}

@Composable
fun MoleculeMapDrawingToolbar(
  drawing: MapDrawing,
  tools: List<DrawingTool> = DrawingTool.entries,
  modifier: Modifier = Modifier,
) {
  Row(modifier.horizontalScroll(rememberScrollState())) {
    for (tool in (listOf(DrawingTool.Select) + tools).distinct()) {
      FilterChip(drawing.tool == tool, { drawing.activate(tool) }, { Text(t("mapDrawing." + tool.name.lowercase(), tool.name)) })
    }
    if (drawing.draft.isNotEmpty()) {
      TextButton({ drawing.finish() }) { Text(t("mapDrawing.finish", "Finish")) }
      TextButton({ drawing.cancel() }) { Text(t("mapDrawing.cancel", "Cancel")) }
    }
    if (drawing.selection.isNotEmpty()) TextButton({ drawing.deleteSelected() }) { Text(t("mapDrawing.delete", "Delete selected")) }
  }
}

@Composable
fun MoleculeMapDrawing(
  drawing: MapDrawing,
  viewport: Viewport,
  modifier: Modifier = Modifier,
  tools: List<DrawingTool> = DrawingTool.entries,
  background: @Composable BoxScope.() -> Unit = {},
) {
  val tokens = LocalTokens.current
  val colors = MaterialTheme.colorScheme
  val title = t("mapDrawing.label", "Map drawing")
  Column(modifier) {
    MoleculeMapDrawingToolbar(drawing, tools)
    Box(Modifier.fillMaxWidth().height(tokens.control * 5)) {
      background()
      Canvas(
        Modifier
          .matchParentSize()
          .semantics { contentDescription = title }
          .pointerInput(viewport, drawing.tool, drawing) {
            detectTapGestures { point ->
              val offset = point - Offset(size.width / 2f, size.height / 2f)
              if (drawing.tool == DrawingTool.Select) {
                val tolerance = Offset(tokens.gap.toPx(), tokens.gap.toPx())
                drawing.select(viewport, offset - tolerance, offset + tolerance)
              } else {
                drawing.append(viewport.unproject(offset))
              }
            }
          }.pointerInput(viewport, drawing.tool, drawing) {
            if (drawing.tool == DrawingTool.Select) {
              var start = Offset.Zero
              detectDragGestures(onDragStart = { start = it }) { change, _ ->
                change.consume()
                val origin = Offset(size.width / 2f, size.height / 2f)
                drawing.select(viewport, start - origin, change.position - origin)
              }
            }
          },
      ) {
        val width = tokens.gap.toPx() / 6

        fun screen(point: GeoPoint) = center + viewport.project(point)
        for (shape in drawing.shapes) {
          val color = if (shape.id in drawing.selection) colors.error else colors.primary
          when (shape.kind) {
            DrawingTool.Circle -> {
              val origin = screen(shape.points.first())
              drawCircle(color, (screen(shape.points.last()) - origin).getDistance(), origin, style = Stroke(width))
            }
            DrawingTool.Pin -> drawCircle(color, width * 3, screen(shape.points.first()))
            else -> {
              val path = if (shape.kind == DrawingTool.Polygon) requireNotNull(closeRing(shape.points)) else shape.points
              path.zipWithNext { a, b -> drawLine(color, screen(a), screen(b), width) }
            }
          }
        }
        drawing.draft.zipWithNext { a, b -> drawLine(colors.secondary, screen(a), screen(b), width) }
        drawing.draft.forEach { drawCircle(colors.secondary, width * 2, screen(it)) }
      }
    }
  }
}
