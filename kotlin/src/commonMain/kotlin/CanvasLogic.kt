package dev.molecule

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round
import kotlin.math.sin
import kotlin.math.sqrt

// ---------------------------------------------------------------------------
// Core 2D geometry, viewport transforms, paths, and spatial hit-testing
// ---------------------------------------------------------------------------

data class CanvasPoint(
  val x: Double,
  val y: Double,
)

data class CanvasSize(
  val width: Double,
  val height: Double,
)

data class CanvasBounds(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double,
) {
  val right: Double get() = x + width
  val bottom: Double get() = y + height
  val centerX: Double get() = x + width / 2.0
  val centerY: Double get() = y + height / 2.0
  val isEmpty: Boolean get() = width <= 0.0 || height <= 0.0
}

data class CanvasViewport(
  val x: Double = 0.0,
  val y: Double = 0.0,
  val zoom: Double = 1.0,
)

data class CanvasViewportLimits(
  val bounds: CanvasBounds? = null,
  val minZoom: Double? = null,
  val maxZoom: Double? = null,
)

enum class CanvasEdgeKind {
  Line,
  Bezier,
  Orthogonal,
}

data class CanvasScreenTranslation(
  val x: Double = 0.0,
  val y: Double = 0.0,
  val zoom: Double = 1.0,
)

sealed interface CanvasZoomSample {
  data class Wheel(
    val at: CanvasPoint,
    val deltaY: Double,
  ) : CanvasZoomSample

  data class Pinch(
    val from: CanvasPoint,
    val at: CanvasPoint,
    val factor: Double,
  ) : CanvasZoomSample
}

fun screenToWorld(
  point: CanvasPoint,
  viewport: CanvasViewport,
): CanvasPoint {
  val safeZoom = if (viewport.zoom == 0.0 || !viewport.zoom.isFinite()) 1.0 else viewport.zoom
  return CanvasPoint(
    x = point.x / safeZoom + viewport.x,
    y = point.y / safeZoom + viewport.y,
  )
}

fun screenToCanvas(
  point: CanvasPoint,
  viewport: CanvasViewport,
): CanvasPoint = screenToWorld(point, viewport)

fun worldToScreen(
  point: CanvasPoint,
  viewport: CanvasViewport,
): CanvasPoint =
  CanvasPoint(
    x = (point.x - viewport.x) * viewport.zoom,
    y = (point.y - viewport.y) * viewport.zoom,
  )

fun canvasToScreen(
  point: CanvasPoint,
  viewport: CanvasViewport,
): CanvasPoint = worldToScreen(point, viewport)

fun clampCanvasViewport(
  viewport: CanvasViewport,
  limits: CanvasViewportLimits? = null,
): CanvasViewport {
  if (limits == null) return viewport
  var x = viewport.x
  var y = viewport.y
  var zoom = viewport.zoom
  if (limits.minZoom != null) zoom = max(limits.minZoom, zoom)
  if (limits.maxZoom != null) zoom = min(limits.maxZoom, zoom)
  val b = limits.bounds
  if (b != null) {
    x = max(b.x, min(b.x + b.width, x))
    y = max(b.y, min(b.y + b.height, y))
  }
  return CanvasViewport(x = x, y = y, zoom = zoom)
}

fun fitCanvasToBounds(
  bounds: CanvasBounds,
  surface: CanvasSize,
  padding: Double = 0.0,
): CanvasViewport {
  if (surface.width <= 0.0 || surface.height <= 0.0 || bounds.width <= 0.0 || bounds.height <= 0.0) {
    return CanvasViewport(x = bounds.x, y = bounds.y, zoom = 1.0)
  }
  val availableW = max(1.0, surface.width - padding * 2.0)
  val availableH = max(1.0, surface.height - padding * 2.0)
  val zoom = min(availableW / bounds.width, availableH / bounds.height)
  val offsetX = (surface.width - bounds.width * zoom) / 2.0
  val offsetY = (surface.height - bounds.height * zoom) / 2.0
  return CanvasViewport(
    x = bounds.x - offsetX / zoom,
    y = bounds.y - offsetY / zoom,
    zoom = zoom,
  )
}

fun panCanvasViewport(
  viewport: CanvasViewport,
  delta: CanvasPoint,
  limits: CanvasViewportLimits? = null,
): CanvasViewport {
  val safeZoom = if (viewport.zoom == 0.0 || !viewport.zoom.isFinite()) 1.0 else viewport.zoom
  return clampCanvasViewport(
    CanvasViewport(
      x = viewport.x - delta.x / safeZoom,
      y = viewport.y - delta.y / safeZoom,
      zoom = viewport.zoom,
    ),
    limits,
  )
}

fun zoomCanvasViewport(
  viewport: CanvasViewport,
  factor: Double,
  from: CanvasPoint,
  at: CanvasPoint = from,
  limits: CanvasViewportLimits? = null,
): CanvasViewport {
  if (!factor.isFinite() || factor <= 0.0) return viewport
  val baseZoom = if (viewport.zoom == 0.0 || !viewport.zoom.isFinite()) 1.0 else viewport.zoom
  val requested = baseZoom * factor
  val clampedZoom = clampCanvasViewport(viewport.copy(zoom = requested), limits).zoom
  if (!clampedZoom.isFinite() || clampedZoom <= 0.0) return viewport
  val anchor = screenToWorld(from, viewport)
  return clampCanvasViewport(
    CanvasViewport(
      x = anchor.x - at.x / clampedZoom,
      y = anchor.y - at.y / clampedZoom,
      zoom = clampedZoom,
    ),
    limits,
  )
}

fun screenTranslationToCanvasViewport(translation: CanvasScreenTranslation): CanvasViewport {
  val scale = if (translation.zoom == 0.0 || !translation.zoom.isFinite()) 1.0 else translation.zoom
  return CanvasViewport(
    x = -translation.x / scale,
    y = -translation.y / scale,
    zoom = translation.zoom,
  )
}

fun canvasViewportToScreenTranslation(viewport: CanvasViewport): CanvasScreenTranslation =
  CanvasScreenTranslation(
    x = -viewport.x * viewport.zoom,
    y = -viewport.y * viewport.zoom,
    zoom = viewport.zoom,
  )

fun zoomFlowViewport(
  translation: CanvasScreenTranslation,
  sample: CanvasZoomSample,
): CanvasScreenTranslation {
  val viewport = screenTranslationToCanvasViewport(translation)
  val limits = CanvasViewportLimits(minZoom = 0.2, maxZoom = 4.0)
  return when (sample) {
    is CanvasZoomSample.Pinch ->
      canvasViewportToScreenTranslation(
        zoomCanvasViewport(viewport, sample.factor, sample.from, sample.at, limits),
      )
    is CanvasZoomSample.Wheel -> {
      val scale = if (viewport.zoom == 0.0 || !viewport.zoom.isFinite()) 1.0 else viewport.zoom
      val zoom =
        clampCanvasViewport(
          viewport.copy(zoom = scale * exp(-sample.deltaY * 0.001)),
          limits,
        ).zoom
      canvasViewportToScreenTranslation(zoomCanvasViewport(viewport, zoom / scale, sample.at))
    }
  }
}

fun takeCanvasDragDelta(
  previous: CanvasPoint,
  cumulative: CanvasPoint,
  zoom: Double,
): CanvasPoint {
  val scale = if (zoom == 0.0 || !zoom.isFinite()) 1.0 else zoom
  return CanvasPoint(
    x = (cumulative.x - previous.x) / scale,
    y = (cumulative.y - previous.y) / scale,
  )
}

fun canvasRectsIntersect(
  a: CanvasBounds,
  b: CanvasBounds,
): Boolean =
  a.x <= b.x + b.width &&
    a.x + a.width >= b.x &&
    a.y <= b.y + b.height &&
    a.y + a.height >= b.y

fun canvasUnionBounds(
  a: CanvasBounds,
  b: CanvasBounds,
): CanvasBounds {
  val x = min(a.x, b.x)
  val y = min(a.y, b.y)
  val right = max(a.x + a.width, b.x + b.width)
  val bottom = max(a.y + a.height, b.y + b.height)
  return CanvasBounds(x = x, y = y, width = right - x, height = bottom - y)
}

fun canvasBoundsFromPoints(
  a: CanvasPoint,
  b: CanvasPoint,
): CanvasBounds {
  val x = min(a.x, b.x)
  val y = min(a.y, b.y)
  return CanvasBounds(x = x, y = y, width = abs(b.x - a.x), height = abs(b.y - a.y))
}

sealed interface CanvasPathSegment {
  val to: CanvasPoint

  data class LineTo(
    override val to: CanvasPoint,
  ) : CanvasPathSegment

  data class CubicTo(
    val control1: CanvasPoint,
    val control2: CanvasPoint,
    override val to: CanvasPoint,
  ) : CanvasPathSegment
}

data class CanvasPath(
  val start: CanvasPoint,
  val segments: List<CanvasPathSegment>,
)

fun horizontalBezierPath(
  start: CanvasPoint,
  to: CanvasPoint,
  minimumHandle: Double,
): CanvasPath {
  val handle = max(minimumHandle, abs(to.x - start.x) / 2.0)
  return CanvasPath(
    start = start,
    segments =
      listOf(
        CanvasPathSegment.CubicTo(
          control1 = CanvasPoint(start.x + handle, start.y),
          control2 = CanvasPoint(to.x - handle, to.y),
          to = to,
        ),
      ),
  )
}

fun canvasPathData(path: CanvasPath): String {
  val sb = StringBuilder()
  sb
    .append("M ")
    .append(path.start.x)
    .append(' ')
    .append(path.start.y)
  for (segment in path.segments) {
    when (segment) {
      is CanvasPathSegment.LineTo ->
        sb
          .append(" L ")
          .append(segment.to.x)
          .append(' ')
          .append(segment.to.y)
      is CanvasPathSegment.CubicTo ->
        sb
          .append(" C ")
          .append(segment.control1.x)
          .append(' ')
          .append(segment.control1.y)
          .append(", ")
          .append(segment.control2.x)
          .append(' ')
          .append(segment.control2.y)
          .append(", ")
          .append(segment.to.x)
          .append(' ')
          .append(segment.to.y)
    }
  }
  return sb.toString()
}

fun buildCanvasEdgePath(
  from: CanvasPoint,
  to: CanvasPoint,
  kind: CanvasEdgeKind,
): String {
  if (kind == CanvasEdgeKind.Bezier) return canvasPathData(horizontalBezierPath(from, to, 20.0))
  val segments = mutableListOf<CanvasPathSegment>()
  if (kind == CanvasEdgeKind.Orthogonal) {
    segments.add(CanvasPathSegment.LineTo(CanvasPoint(to.x, from.y)))
  }
  segments.add(CanvasPathSegment.LineTo(to))
  return canvasPathData(CanvasPath(start = from, segments = segments))
}

data class CanvasAffineTransform(
  val a: Double = 1.0,
  val b: Double = 0.0,
  val c: Double = 0.0,
  val d: Double = 1.0,
  val e: Double = 0.0,
  val f: Double = 0.0,
) {
  companion object {
    fun rotationAround(
      degrees: Double,
      cx: Double,
      cy: Double,
    ): CanvasAffineTransform {
      val rad = degrees * PI / 180.0
      val cosA = cos(rad)
      val sinA = sin(rad)
      return CanvasAffineTransform(
        a = cosA,
        b = sinA,
        c = -sinA,
        d = cosA,
        e = cx - cosA * cx + sinA * cy,
        f = cy - sinA * cx - cosA * cy,
      )
    }
  }
}

sealed interface CanvasHitShape {
  data class Rect(
    val bounds: CanvasBounds,
  ) : CanvasHitShape

  data class Ellipse(
    val cx: Double,
    val cy: Double,
    val rx: Double,
    val ry: Double,
  ) : CanvasHitShape

  data class StrokePath(
    val path: CanvasPath,
    val width: Double,
  ) : CanvasHitShape
}

enum class CanvasHitKind {
  Node,
  Resize,
  Port,
  Edge,
}

data class CanvasHitRegion<T>(
  val key: String,
  val kind: CanvasHitKind,
  val value: T,
  val shape: CanvasHitShape,
  val ownerKey: String? = null,
  val transform: CanvasAffineTransform? = null,
  val paintOrder: Int? = null,
)

private fun hypot2(
  dx: Double,
  dy: Double,
): Double = sqrt(dx * dx + dy * dy)

private fun invertCanvasPoint(
  point: CanvasPoint,
  transform: CanvasAffineTransform?,
): CanvasPoint? {
  if (transform == null) return point
  val det = transform.a * transform.d - transform.b * transform.c
  if (det == 0.0 || !det.isFinite()) return null
  val x = point.x - transform.e
  val y = point.y - transform.f
  return CanvasPoint(
    x = (transform.d * x - transform.c * y) / det,
    y = (transform.a * y - transform.b * x) / det,
  )
}

private fun distanceToSegment(
  point: CanvasPoint,
  from: CanvasPoint,
  to: CanvasPoint,
): Double {
  val dx = to.x - from.x
  val dy = to.y - from.y
  val lenSq = dx * dx + dy * dy
  if (lenSq == 0.0) return hypot2(point.x - from.x, point.y - from.y)
  val u = (((point.x - from.x) * dx + (point.y - from.y) * dy) / lenSq).coerceIn(0.0, 1.0)
  return hypot2(point.x - from.x - u * dx, point.y - from.y - u * dy)
}

private fun midpoint2(
  a: CanvasPoint,
  b: CanvasPoint,
): CanvasPoint = CanvasPoint((a.x + b.x) / 2.0, (a.y + b.y) / 2.0)

private fun hitsCubicBezier(
  point: CanvasPoint,
  a: CanvasPoint,
  b: CanvasPoint,
  c: CanvasPoint,
  d: CanvasPoint,
  radius: Double,
  depth: Int = 0,
): Boolean {
  val minX = min(min(a.x, b.x), min(c.x, d.x))
  val maxX = max(max(a.x, b.x), max(c.x, d.x))
  val minY = min(min(a.y, b.y), min(c.y, d.y))
  val maxY = max(max(a.y, b.y), max(c.y, d.y))
  if (point.x < minX - radius || point.x > maxX + radius || point.y < minY - radius || point.y > maxY + radius) {
    return false
  }
  val tolerance = min(0.05, radius / 20.0)
  val flatness = max(distanceToSegment(b, a, d), distanceToSegment(c, a, d))
  val distance = distanceToSegment(point, a, d)
  if (distance > radius + flatness) return false
  if (distance < radius - flatness) return true
  if (flatness <= tolerance || depth >= 16) return distance <= radius

  val ab = midpoint2(a, b)
  val bc = midpoint2(b, c)
  val cd = midpoint2(c, d)
  val first = midpoint2(ab, bc)
  val second = midpoint2(bc, cd)
  val split = midpoint2(first, second)
  return hitsCubicBezier(point, a, ab, first, split, radius, depth + 1) ||
    hitsCubicBezier(point, split, second, cd, d, radius, depth + 1)
}

private fun shapeContainsPoint(
  point: CanvasPoint,
  shape: CanvasHitShape,
): Boolean =
  when (shape) {
    is CanvasHitShape.Rect ->
      shape.bounds.width > 0.0 &&
        shape.bounds.height > 0.0 &&
        point.x >= shape.bounds.x &&
        point.x <= shape.bounds.x + shape.bounds.width &&
        point.y >= shape.bounds.y &&
        point.y <= shape.bounds.y + shape.bounds.height
    is CanvasHitShape.Ellipse ->
      shape.rx > 0.0 &&
        shape.ry > 0.0 &&
        hypot2((point.x - shape.cx) / shape.rx, (point.y - shape.cy) / shape.ry) <= 1.0
    is CanvasHitShape.StrokePath -> {
      if (shape.width <= 0.0) {
        false
      } else {
        val radius = shape.width / 2.0
        var from = shape.path.start
        var matched = false
        for (segment in shape.path.segments) {
          val hit =
            when (segment) {
              is CanvasPathSegment.LineTo -> distanceToSegment(point, from, segment.to) <= radius
              is CanvasPathSegment.CubicTo ->
                hitsCubicBezier(point, from, segment.control1, segment.control2, segment.to, radius)
            }
          if (hit) {
            matched = true
            break
          }
          from = segment.to
        }
        matched
      }
    }
  }

fun <T> hitTestCanvas(
  point: CanvasPoint,
  items: List<CanvasHitRegion<T>>,
): T? {
  data class OrderedHit(
    val item: CanvasHitRegion<T>,
    val order: Int,
  )
  val hits =
    items
      .mapIndexedNotNull { index, item ->
        val local = invertCanvasPoint(point, item.transform)
        if (local != null && shapeContainsPoint(local, item.shape)) {
          OrderedHit(item, item.paintOrder ?: index)
        } else {
          null
        }
      }.sortedByDescending { it.order }
  val top = hits.firstOrNull()?.item ?: return null
  if (top.kind == CanvasHitKind.Node) {
    val control =
      hits.firstOrNull {
        it.item.ownerKey == top.key && (it.item.kind == CanvasHitKind.Resize || it.item.kind == CanvasHitKind.Port)
      }
    if (control != null) return control.item.value
  }
  return top.value
}

// ---------------------------------------------------------------------------
// Snapping, alignment guides, interaction mutex, and bounded history stack
// ---------------------------------------------------------------------------

fun snapScalarToGrid(
  value: Double,
  gridSize: Double,
): Double {
  if (!gridSize.isFinite() || gridSize <= 0.0) return value
  return round(value / gridSize) * gridSize
}

enum class CanvasGuideAxis {
  Vertical,
  Horizontal,
}

data class CanvasAlignmentGuide(
  val axis: CanvasGuideAxis,
  val position: Double,
  val start: Double,
  val end: Double,
)

data class CanvasSnapResult(
  val dx: Double,
  val dy: Double,
  val guides: List<CanvasAlignmentGuide>,
)

fun computeSnapGuides(
  moving: CanvasBounds,
  targets: List<CanvasBounds>,
  threshold: Double = 6.0,
  gridSize: Double = 0.0,
): CanvasSnapResult {
  val movingX = listOf(moving.x, moving.centerX, moving.right)
  val movingY = listOf(moving.y, moving.centerY, moving.bottom)

  var bestDx: Double? = null
  var bestXDist = threshold
  var bestXGuide: CanvasAlignmentGuide? = null

  var bestDy: Double? = null
  var bestYDist = threshold
  var bestYGuide: CanvasAlignmentGuide? = null

  for (target in targets) {
    val targetX = listOf(target.x, target.centerX, target.right)
    for (mx in movingX) {
      for (tx in targetX) {
        val diff = tx - mx
        val dist = abs(diff)
        if (dist < bestXDist || (dist == bestXDist && bestXGuide == null)) {
          bestXDist = dist
          bestDx = diff
          bestXGuide =
            CanvasAlignmentGuide(
              axis = CanvasGuideAxis.Vertical,
              position = tx,
              start = min(moving.y, target.y),
              end = max(moving.bottom, target.bottom),
            )
        }
      }
    }
    val targetY = listOf(target.y, target.centerY, target.bottom)
    for (my in movingY) {
      for (ty in targetY) {
        val diff = ty - my
        val dist = abs(diff)
        if (dist < bestYDist || (dist == bestYDist && bestYGuide == null)) {
          bestYDist = dist
          bestDy = diff
          bestYGuide =
            CanvasAlignmentGuide(
              axis = CanvasGuideAxis.Horizontal,
              position = ty,
              start = min(moving.x, target.x),
              end = max(moving.right, target.right),
            )
        }
      }
    }
  }

  val dx = bestDx ?: if (gridSize > 0.0) snapScalarToGrid(moving.x, gridSize) - moving.x else 0.0
  val dy = bestDy ?: if (gridSize > 0.0) snapScalarToGrid(moving.y, gridSize) - moving.y else 0.0
  val guides =
    buildList {
      if (bestXGuide != null) add(bestXGuide)
      if (bestYGuide != null) add(bestYGuide)
    }
  return CanvasSnapResult(dx = dx, dy = dy, guides = guides)
}

class CanvasInteractionLock<T> {
  private var current: T? = null

  val active: T? get() = current

  fun begin(owner: T): Boolean {
    if (current != null) return false
    current = owner
    return true
  }

  fun take(owner: T): Boolean {
    if (current != owner) return false
    current = null
    return true
  }

  fun release(owner: T) {
    if (current == owner) current = null
  }
}

class CanvasHistoryStack<T>(
  private val limit: Int = 100,
) {
  private val undoStack = mutableListOf<T>()
  private val redoStack = mutableListOf<T>()

  val canUndo: Boolean get() = undoStack.isNotEmpty()
  val canRedo: Boolean get() = redoStack.isNotEmpty()
  val undoCount: Int get() = undoStack.size
  val redoCount: Int get() = redoStack.size

  fun push(snapshot: T) {
    undoStack.add(snapshot)
    if (limit > 0 && undoStack.size > limit) {
      undoStack.removeAt(0)
    }
    redoStack.clear()
  }

  fun undo(current: T): T? {
    if (undoStack.isEmpty()) return null
    val previous = undoStack.removeAt(undoStack.lastIndex)
    redoStack.add(current)
    return previous
  }

  fun redo(current: T): T? {
    if (redoStack.isEmpty()) return null
    val next = redoStack.removeAt(redoStack.lastIndex)
    undoStack.add(current)
    return next
  }

  fun clear() {
    undoStack.clear()
    redoStack.clear()
  }
}

// ---------------------------------------------------------------------------
// Headless Canvas Scene Engine (multi-select, z-order, undo/redo, JSON)
// ---------------------------------------------------------------------------

enum class CanvasItemKind(
  val wire: String,
) {
  Rect("rect"),
  Ellipse("ellipse"),
  Line("line"),
  Path("path"),
  Text("text"),
  Group("group"),
  ;

  companion object {
    fun fromWire(value: String): CanvasItemKind = entries.firstOrNull { it.wire == value } ?: Rect
  }
}

data class CanvasSceneItem(
  val id: String,
  val kind: CanvasItemKind,
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double,
  val rotation: Double = 0.0,
  val scaleX: Double = 1.0,
  val scaleY: Double = 1.0,
  val zIndex: Int = 0,
  val fill: String? = null,
  val stroke: String? = "#1f2937",
  val strokeWidth: Double = 2.0,
  val opacity: Double = 1.0,
  val cornerRadius: Double = 0.0,
  val text: String = "",
  val points: List<CanvasPoint> = emptyList(),
  val locked: Boolean = false,
  val visible: Boolean = true,
  val groupId: String? = null,
  val metadata: Map<String, String> = emptyMap(),
) {
  fun bounds(): CanvasBounds {
    if (kind == CanvasItemKind.Path && points.isNotEmpty()) {
      var minX = points.first().x
      var maxX = minX
      var minY = points.first().y
      var maxY = minY
      for (p in points) {
        if (p.x < minX) minX = p.x
        if (p.x > maxX) maxX = p.x
        if (p.y < minY) minY = p.y
        if (p.y > maxY) maxY = p.y
      }
      return CanvasBounds(minX, minY, max(1.0, maxX - minX), max(1.0, maxY - minY))
    }
    return CanvasBounds(x, y, max(0.0, width * abs(scaleX)), max(0.0, height * abs(scaleY)))
  }
}

data class CanvasSceneState(
  val items: List<CanvasSceneItem> = emptyList(),
  val selection: Set<String> = emptySet(),
  val viewport: CanvasViewport = CanvasViewport(),
  val gridSize: Double = 8.0,
  val snapEnabled: Boolean = true,
)

enum class CanvasZOrderAction {
  BringToFront,
  SendToBack,
  BringForward,
  SendBackward,
}

enum class CanvasAlignMode {
  Left,
  Center,
  Right,
  Top,
  Middle,
  Bottom,
}

enum class CanvasDistributeAxis {
  Horizontal,
  Vertical,
}

class CanvasSceneEngine(
  initial: CanvasSceneState = CanvasSceneState(),
  historyLimit: Int = 100,
) {
  var state: CanvasSceneState = initial
    private set

  private val history = CanvasHistoryStack<List<CanvasSceneItem>>(historyLimit)
  private var clipboard: List<CanvasSceneItem> = emptyList()
  private var pasteCounter = 0

  val canUndo: Boolean get() = history.canUndo
  val canRedo: Boolean get() = history.canRedo

  private fun commitItems(nextItems: List<CanvasSceneItem>) {
    history.push(state.items)
    val validIds = nextItems.map { it.id }.toSet()
    state = state.copy(items = nextItems, selection = state.selection.filter { it in validIds }.toSet())
  }

  fun screenToWorld(point: CanvasPoint): CanvasPoint = dev.molecule.screenToWorld(point, state.viewport)

  fun worldToScreen(point: CanvasPoint): CanvasPoint = dev.molecule.worldToScreen(point, state.viewport)

  fun pan(
    delta: CanvasPoint,
    limits: CanvasViewportLimits? = null,
  ): CanvasViewport {
    val next = panCanvasViewport(state.viewport, delta, limits)
    state = state.copy(viewport = next)
    return next
  }

  fun zoom(
    factor: Double,
    from: CanvasPoint,
    at: CanvasPoint = from,
    limits: CanvasViewportLimits? = null,
  ): CanvasViewport {
    val next = zoomCanvasViewport(state.viewport, factor, from, at, limits)
    state = state.copy(viewport = next)
    return next
  }

  fun fitToBounds(
    surface: CanvasSize,
    padding: Double = 24.0,
  ): CanvasViewport {
    val visible = state.items.filter { it.visible }
    if (visible.isEmpty()) return state.viewport
    var union = visible.first().bounds()
    for (i in 1 until visible.size) {
      union = canvasUnionBounds(union, visible[i].bounds())
    }
    val next = fitCanvasToBounds(union, surface, padding)
    state = state.copy(viewport = next)
    return next
  }

  fun setGrid(
    gridSize: Double,
    snapEnabled: Boolean = state.snapEnabled,
  ) {
    state = state.copy(gridSize = max(0.0, gridSize), snapEnabled = snapEnabled)
  }

  fun addItem(item: CanvasSceneItem): CanvasSceneItem {
    val nextZ = if (item.zIndex != 0 || state.items.isEmpty()) item.zIndex else (state.items.maxOf { it.zIndex } + 1)
    val placed = item.copy(zIndex = nextZ)
    commitItems(state.items + placed)
    return placed
  }

  fun updateItem(
    id: String,
    updater: (CanvasSceneItem) -> CanvasSceneItem,
  ): Boolean {
    if (state.items.none { it.id == id }) return false
    commitItems(state.items.map { if (it.id == id) updater(it) else it })
    return true
  }

  fun removeSelected(): Int {
    if (state.selection.isEmpty()) return 0
    val removed = state.items.count { it.id in state.selection && !it.locked }
    if (removed == 0) return 0
    val next = state.items.filterNot { it.id in state.selection && !it.locked }
    commitItems(next)
    return removed
  }

  fun select(
    ids: Set<String>,
    additive: Boolean = false,
  ): Set<String> {
    val existing = state.items.map { it.id }.toSet()
    val valid = ids.filter { it in existing }.toSet()
    val next = if (additive) state.selection + valid else valid
    state = state.copy(selection = next)
    return next
  }

  fun toggleSelection(id: String): Set<String> {
    if (state.items.none { it.id == id }) return state.selection
    val next = if (id in state.selection) state.selection - id else state.selection + id
    state = state.copy(selection = next)
    return next
  }

  fun clearSelection() {
    state = state.copy(selection = emptySet())
  }

  fun hitTest(worldPoint: CanvasPoint): CanvasSceneItem? {
    val regions =
      state.items
        .filter { it.visible }
        .sortedBy { it.zIndex }
        .mapIndexed { idx, item ->
          val b = item.bounds()
          val shape =
            when (item.kind) {
              CanvasItemKind.Ellipse ->
                CanvasHitShape.Ellipse(b.centerX, b.centerY, max(1.0, b.width / 2.0), max(1.0, b.height / 2.0))
              CanvasItemKind.Line -> {
                val p1 = item.points.firstOrNull() ?: CanvasPoint(item.x, item.y)
                val p2 = item.points.lastOrNull() ?: CanvasPoint(item.x + item.width, item.y + item.height)
                CanvasHitShape.StrokePath(
                  CanvasPath(p1, listOf(CanvasPathSegment.LineTo(p2))),
                  max(8.0, item.strokeWidth),
                )
              }
              CanvasItemKind.Path -> {
                if (item.points.size >= 2) {
                  CanvasHitShape.StrokePath(
                    CanvasPath(
                      item.points.first(),
                      item.points.drop(1).map { CanvasPathSegment.LineTo(it) },
                    ),
                    max(8.0, item.strokeWidth),
                  )
                } else {
                  CanvasHitShape.Rect(b)
                }
              }
              else -> CanvasHitShape.Rect(b)
            }
          val transform =
            if (item.rotation != 0.0) {
              CanvasAffineTransform.rotationAround(item.rotation, b.centerX, b.centerY)
            } else {
              null
            }
          CanvasHitRegion(
            key = item.id,
            kind = CanvasHitKind.Node,
            value = item,
            shape = shape,
            transform = transform,
            paintOrder = idx,
          )
        }
    return hitTestCanvas(worldPoint, regions)
  }

  fun selectInMarquee(
    rect: CanvasBounds,
    additive: Boolean = false,
  ): Set<String> {
    val matched =
      state.items
        .filter { it.visible && !it.locked && canvasRectsIntersect(it.bounds(), rect) }
        .map { it.id }
        .toSet()
    val next = if (additive) state.selection + matched else matched
    state = state.copy(selection = next)
    return next
  }

  fun selectionBounds(): CanvasBounds? {
    val selected = state.items.filter { it.id in state.selection }
    if (selected.isEmpty()) return null
    var acc = selected.first().bounds()
    for (i in 1 until selected.size) {
      acc = canvasUnionBounds(acc, selected[i].bounds())
    }
    return acc
  }

  fun moveSelected(
    dx: Double,
    dy: Double,
    snapToGuides: Boolean = state.snapEnabled,
    guideThreshold: Double = 6.0,
  ): CanvasSnapResult {
    val movable = state.items.filter { it.id in state.selection && !it.locked }
    if (movable.isEmpty()) return CanvasSnapResult(0.0, 0.0, emptyList())
    var envelope = movable.first().bounds()
    for (i in 1 until movable.size) {
      envelope = canvasUnionBounds(envelope, movable[i].bounds())
    }
    val proposed = envelope.copy(x = envelope.x + dx, y = envelope.y + dy)
    val snap =
      if (snapToGuides) {
        val targets = state.items.filter { it.id !in state.selection && it.visible }.map { it.bounds() }
        computeSnapGuides(proposed, targets, guideThreshold, state.gridSize)
      } else {
        CanvasSnapResult(0.0, 0.0, emptyList())
      }
    val finalDx = dx + snap.dx
    val finalDy = dy + snap.dy
    commitItems(
      state.items.map { item ->
        if (item.id in state.selection && !item.locked) {
          item.copy(
            x = item.x + finalDx,
            y = item.y + finalDy,
            points = item.points.map { CanvasPoint(it.x + finalDx, it.y + finalDy) },
          )
        } else {
          item
        }
      },
    )
    return snap
  }

  fun resizeSelected(
    scaleX: Double,
    scaleY: Double,
    anchor: CanvasPoint? = null,
  ): Boolean {
    if (!scaleX.isFinite() || !scaleY.isFinite() || scaleX <= 0.0 || scaleY <= 0.0) return false
    val bounds = selectionBounds() ?: return false
    val origin = anchor ?: CanvasPoint(bounds.x, bounds.y)
    val movableIds =
      state.items
        .filter { it.id in state.selection && !it.locked }
        .map { it.id }
        .toSet()
    if (movableIds.isEmpty()) return false
    commitItems(
      state.items.map { item ->
        if (item.id in movableIds) {
          val nextX = origin.x + (item.x - origin.x) * scaleX
          val nextY = origin.y + (item.y - origin.y) * scaleY
          val nextPoints =
            item.points.map { p ->
              CanvasPoint(origin.x + (p.x - origin.x) * scaleX, origin.y + (p.y - origin.y) * scaleY)
            }
          item.copy(
            x = nextX,
            y = nextY,
            width = max(1.0, item.width * scaleX),
            height = max(1.0, item.height * scaleY),
            points = nextPoints,
          )
        } else {
          item
        }
      },
    )
    return true
  }

  fun rotateSelected(deltaDegrees: Double): Boolean {
    if (!deltaDegrees.isFinite()) return false
    val movableIds =
      state.items
        .filter { it.id in state.selection && !it.locked }
        .map { it.id }
        .toSet()
    if (movableIds.isEmpty()) return false
    commitItems(
      state.items.map { item ->
        if (item.id in movableIds) {
          item.copy(rotation = ((item.rotation + deltaDegrees) % 360.0 + 360.0) % 360.0)
        } else {
          item
        }
      },
    )
    return true
  }

  fun alignSelected(mode: CanvasAlignMode): Boolean {
    val selected = state.items.filter { it.id in state.selection && !it.locked }
    if (selected.size < 2) return false
    var env = selected.first().bounds()
    for (i in 1 until selected.size) env = canvasUnionBounds(env, selected[i].bounds())
    val selectedIds = selected.map { it.id }.toSet()
    commitItems(
      state.items.map { item ->
        if (item.id !in selectedIds) {
          item
        } else {
          val b = item.bounds()
          var dx = 0.0
          var dy = 0.0
          when (mode) {
            CanvasAlignMode.Left -> dx = env.x - b.x
            CanvasAlignMode.Right -> dx = env.right - b.right
            CanvasAlignMode.Center -> dx = env.centerX - b.centerX
            CanvasAlignMode.Top -> dy = env.y - b.y
            CanvasAlignMode.Bottom -> dy = env.bottom - b.bottom
            CanvasAlignMode.Middle -> dy = env.centerY - b.centerY
          }
          item.copy(
            x = item.x + dx,
            y = item.y + dy,
            points = item.points.map { CanvasPoint(it.x + dx, it.y + dy) },
          )
        }
      },
    )
    return true
  }

  fun distributeSelected(axis: CanvasDistributeAxis): Boolean {
    val selected = state.items.filter { it.id in state.selection && !it.locked }
    if (selected.size < 3) return false
    val ordered =
      selected.sortedBy { item ->
        val b = item.bounds()
        if (axis == CanvasDistributeAxis.Horizontal) b.x else b.y
      }
    val firstB = ordered.first().bounds()
    val lastB = ordered.last().bounds()
    val totalSpan =
      if (axis == CanvasDistributeAxis.Horizontal) lastB.right - firstB.x else lastB.bottom - firstB.y
    val occupied =
      ordered.sumOf { item ->
        val b = item.bounds()
        if (axis == CanvasDistributeAxis.Horizontal) b.width else b.height
      }
    val gap = (totalSpan - occupied) / (ordered.size - 1)
    val offsets = mutableMapOf<String, Double>()
    var cursor = if (axis == CanvasDistributeAxis.Horizontal) firstB.right else firstB.bottom
    for (i in 1 until ordered.lastIndex) {
      val item = ordered[i]
      val b = item.bounds()
      val desired = cursor + gap
      val current = if (axis == CanvasDistributeAxis.Horizontal) b.x else b.y
      offsets[item.id] = desired - current
      cursor = desired + if (axis == CanvasDistributeAxis.Horizontal) b.width else b.height
    }
    commitItems(
      state.items.map { item ->
        val delta = offsets[item.id] ?: return@map item
        val dx = if (axis == CanvasDistributeAxis.Horizontal) delta else 0.0
        val dy = if (axis == CanvasDistributeAxis.Vertical) delta else 0.0
        item.copy(
          x = item.x + dx,
          y = item.y + dy,
          points = item.points.map { CanvasPoint(it.x + dx, it.y + dy) },
        )
      },
    )
    return true
  }

  fun reorderZ(
    id: String,
    action: CanvasZOrderAction,
  ): Boolean {
    val ordered = state.items.sortedBy { it.zIndex }.toMutableList()
    val index = ordered.indexOfFirst { it.id == id }
    if (index == -1) return false
    val item = ordered.removeAt(index)
    val targetIndex =
      when (action) {
        CanvasZOrderAction.BringToFront -> ordered.size
        CanvasZOrderAction.SendToBack -> 0
        CanvasZOrderAction.BringForward -> min(ordered.size, index + 1)
        CanvasZOrderAction.SendBackward -> max(0, index - 1)
      }
    ordered.add(targetIndex, item)
    val normalized = ordered.mapIndexed { z, entry -> entry.copy(zIndex = z) }
    commitItems(normalized)
    return true
  }

  fun copySelected(): List<CanvasSceneItem> {
    clipboard = state.items.filter { it.id in state.selection }
    return clipboard
  }

  fun paste(offset: CanvasPoint = CanvasPoint(16.0, 16.0)): List<CanvasSceneItem> {
    if (clipboard.isEmpty()) return emptyList()
    pasteCounter++
    val maxZ = state.items.maxOfOrNull { it.zIndex } ?: -1
    val created =
      clipboard.mapIndexed { idx, src ->
        src.copy(
          id = "${src.id}-copy-$pasteCounter-$idx",
          x = src.x + offset.x,
          y = src.y + offset.y,
          zIndex = maxZ + idx + 1,
          points = src.points.map { CanvasPoint(it.x + offset.x, it.y + offset.y) },
        )
      }
    commitItems(state.items + created)
    state = state.copy(selection = created.map { it.id }.toSet())
    return created
  }

  fun duplicateSelected(offset: CanvasPoint = CanvasPoint(16.0, 16.0)): List<CanvasSceneItem> {
    val saved = clipboard
    copySelected()
    val created = paste(offset)
    clipboard = saved
    return created
  }

  fun undo(): Boolean {
    val previous = history.undo(state.items) ?: return false
    val validIds = previous.map { it.id }.toSet()
    state = state.copy(items = previous, selection = state.selection.filter { it in validIds }.toSet())
    return true
  }

  fun redo(): Boolean {
    val next = history.redo(state.items) ?: return false
    val validIds = next.map { it.id }.toSet()
    state = state.copy(items = next, selection = state.selection.filter { it in validIds }.toSet())
    return true
  }

  fun toJson(): String = serializeCanvasSceneState(state)

  fun fromJson(raw: String) {
    val decoded = deserializeCanvasSceneState(raw)
    history.clear()
    state = decoded
  }
}

fun serializeCanvasSceneState(state: CanvasSceneState): String {
  val root =
    buildJsonObject {
      put("gridSize", state.gridSize)
      put("snapEnabled", state.snapEnabled)
      put(
        "viewport",
        buildJsonObject {
          put("x", state.viewport.x)
          put("y", state.viewport.y)
          put("zoom", state.viewport.zoom)
        },
      )
      put(
        "selection",
        buildJsonArray {
          for (id in state.selection.sorted()) add(JsonPrimitive(id))
        },
      )
      put(
        "items",
        buildJsonArray {
          for (item in state.items) {
            add(
              buildJsonObject {
                put("id", item.id)
                put("kind", item.kind.wire)
                put("x", item.x)
                put("y", item.y)
                put("width", item.width)
                put("height", item.height)
                put("rotation", item.rotation)
                put("scaleX", item.scaleX)
                put("scaleY", item.scaleY)
                put("zIndex", item.zIndex)
                if (item.fill != null) put("fill", item.fill)
                if (item.stroke != null) put("stroke", item.stroke)
                put("strokeWidth", item.strokeWidth)
                put("opacity", item.opacity)
                put("cornerRadius", item.cornerRadius)
                put("text", item.text)
                put("locked", item.locked)
                put("visible", item.visible)
                if (item.groupId != null) put("groupId", item.groupId)
                put(
                  "points",
                  buildJsonArray {
                    for (p in item.points) {
                      add(
                        buildJsonObject {
                          put("x", p.x)
                          put("y", p.y)
                        },
                      )
                    }
                  },
                )
                put(
                  "metadata",
                  buildJsonObject {
                    for ((k, v) in item.metadata) put(k, v)
                  },
                )
              },
            )
          }
        },
      )
    }
  return root.toString()
}

fun deserializeCanvasSceneState(raw: String): CanvasSceneState {
  val root = Json.parseToJsonElement(raw).jsonObject
  val vpObj = root["viewport"]?.jsonObject
  val viewport =
    CanvasViewport(
      x = vpObj?.get("x")?.jsonPrimitive?.doubleOrNull ?: 0.0,
      y = vpObj?.get("y")?.jsonPrimitive?.doubleOrNull ?: 0.0,
      zoom = vpObj?.get("zoom")?.jsonPrimitive?.doubleOrNull ?: 1.0,
    )
  val gridSize = root["gridSize"]?.jsonPrimitive?.doubleOrNull ?: 8.0
  val snapEnabled = root["snapEnabled"]?.jsonPrimitive?.booleanOrNull ?: true
  val selection =
    root["selection"]
      ?.jsonArray
      ?.mapNotNull { it.jsonPrimitive.contentOrNull }
      ?.toSet()
      ?: emptySet()
  val items =
    root["items"]?.jsonArray?.map { el ->
      val o: JsonObject = el.jsonObject
      val pts =
        o["points"]?.jsonArray?.map { pt ->
          val po = pt.jsonObject
          CanvasPoint(
            x = po["x"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
            y = po["y"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
          )
        } ?: emptyList()
      val meta =
        o["metadata"]
          ?.jsonObject
          ?.entries
          ?.associate { (k, v) -> k to (v.jsonPrimitive.contentOrNull ?: "") }
          ?: emptyMap()
      CanvasSceneItem(
        id = o["id"]?.jsonPrimitive?.contentOrNull ?: "",
        kind = CanvasItemKind.fromWire(o["kind"]?.jsonPrimitive?.contentOrNull ?: "rect"),
        x = o["x"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        y = o["y"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        width = o["width"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        height = o["height"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        rotation = o["rotation"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        scaleX = o["scaleX"]?.jsonPrimitive?.doubleOrNull ?: 1.0,
        scaleY = o["scaleY"]?.jsonPrimitive?.doubleOrNull ?: 1.0,
        zIndex = o["zIndex"]?.jsonPrimitive?.intOrNull ?: 0,
        fill = o["fill"]?.jsonPrimitive?.contentOrNull,
        stroke = o["stroke"]?.jsonPrimitive?.contentOrNull,
        strokeWidth = o["strokeWidth"]?.jsonPrimitive?.doubleOrNull ?: 2.0,
        opacity = o["opacity"]?.jsonPrimitive?.doubleOrNull ?: 1.0,
        cornerRadius = o["cornerRadius"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        text = o["text"]?.jsonPrimitive?.contentOrNull ?: "",
        points = pts,
        locked = o["locked"]?.jsonPrimitive?.booleanOrNull ?: false,
        visible = o["visible"]?.jsonPrimitive?.booleanOrNull ?: true,
        groupId = o["groupId"]?.jsonPrimitive?.contentOrNull,
        metadata = meta,
      )
    } ?: emptyList()
  return CanvasSceneState(
    items = items,
    selection = selection,
    viewport = viewport,
    gridSize = gridSize,
    snapEnabled = snapEnabled,
  )
}

// ---------------------------------------------------------------------------
// Domain submodule 1: Flow graph logic
// ---------------------------------------------------------------------------

const val FLOW_DEFAULT_NODE_WIDTH: Double = 180.0
const val FLOW_DEFAULT_NODE_HEIGHT: Double = 80.0
const val FLOW_EDGE_HIT_WIDTH: Double = 14.0
const val FLOW_PORT_RADIUS: Double = 6.0

data class FlowNodeData(
  val id: String,
  val type: String = "default",
  val label: String = id,
  val position: CanvasPoint,
  val width: Double = FLOW_DEFAULT_NODE_WIDTH,
  val height: Double = FLOW_DEFAULT_NODE_HEIGHT,
  val inputs: List<String> = listOf("in"),
  val outputs: List<String> = listOf("out"),
  val metadata: Map<String, String> = emptyMap(),
)

data class FlowEdgeData(
  val id: String,
  val source: String,
  val target: String,
  val sourceHandle: String? = null,
  val targetHandle: String? = null,
  val label: String? = null,
)

data class FlowGraphState(
  val nodes: List<FlowNodeData>,
  val edges: List<FlowEdgeData>,
  val selectedNodeIds: Set<String> = emptySet(),
  val selectedEdgeIds: Set<String> = emptySet(),
  val viewport: CanvasScreenTranslation = CanvasScreenTranslation(),
)

fun flowDefaultSourcePort(node: FlowNodeData): CanvasPoint = CanvasPoint(node.position.x + node.width, node.position.y + node.height / 2.0)

fun flowDefaultTargetPort(node: FlowNodeData): CanvasPoint = CanvasPoint(node.position.x, node.position.y + node.height / 2.0)

fun flowCurve(
  a: CanvasPoint,
  b: CanvasPoint,
): CanvasPath = horizontalBezierPath(a, b, 40.0)

fun flowMoveNode(
  nodes: List<FlowNodeData>,
  id: String,
  position: CanvasPoint,
): List<FlowNodeData> = nodes.map { if (it.id == id) it.copy(position = position) else it }

fun flowTranslateNode(
  nodes: List<FlowNodeData>,
  id: String,
  dx: Double,
  dy: Double,
): List<FlowNodeData> =
  nodes.map {
    if (it.id == id) {
      it.copy(position = CanvasPoint(it.position.x + dx, it.position.y + dy))
    } else {
      it
    }
  }

fun flowRemoveNode(
  nodes: List<FlowNodeData>,
  edges: List<FlowEdgeData>,
  id: String,
): Pair<List<FlowNodeData>, List<FlowEdgeData>> = nodes.filterNot { it.id == id } to edges.filterNot { it.source == id || it.target == id }

fun flowRemoveEdge(
  edges: List<FlowEdgeData>,
  id: String,
): List<FlowEdgeData> = edges.filterNot { it.id == id }

fun flowWouldCreateCycle(
  nodes: List<FlowNodeData>,
  edges: List<FlowEdgeData>,
  source: String,
  target: String,
): Boolean {
  if (source == target) return true
  val adj = mutableMapOf<String, MutableList<String>>()
  for (n in nodes) adj[n.id] = mutableListOf()
  for (e in edges) {
    adj.getOrPut(e.source) { mutableListOf() }.add(e.target)
  }
  val visited = mutableSetOf<String>()
  val queue = ArrayDeque<String>()
  queue.add(target)
  visited.add(target)
  while (queue.isNotEmpty()) {
    val cur = queue.removeFirst()
    if (cur == source) return true
    for (next in adj[cur].orEmpty()) {
      if (visited.add(next)) queue.add(next)
    }
  }
  return false
}

fun flowValidateConnection(
  nodes: List<FlowNodeData>,
  edges: List<FlowEdgeData>,
  candidate: FlowEdgeData,
  allowCycles: Boolean = false,
): String? {
  if (candidate.source == candidate.target) return "Self-loop connections are not allowed"
  val sourceNode = nodes.firstOrNull { it.id == candidate.source } ?: return "Source node not found"
  val targetNode = nodes.firstOrNull { it.id == candidate.target } ?: return "Target node not found"
  if (candidate.sourceHandle != null && sourceNode.outputs.isNotEmpty() && candidate.sourceHandle !in sourceNode.outputs) {
    return "Unknown output port '${candidate.sourceHandle}'"
  }
  if (candidate.targetHandle != null && targetNode.inputs.isNotEmpty() && candidate.targetHandle !in targetNode.inputs) {
    return "Unknown input port '${candidate.targetHandle}'"
  }
  val duplicate =
    edges.any {
      it.source == candidate.source &&
        it.target == candidate.target &&
        it.sourceHandle == candidate.sourceHandle &&
        it.targetHandle == candidate.targetHandle
    }
  if (duplicate) return "Connection already exists"
  if (!allowCycles && flowWouldCreateCycle(nodes, edges, candidate.source, candidate.target)) {
    return "Connection would create a cycle"
  }
  return null
}

fun flowAddEdge(
  nodes: List<FlowNodeData>,
  edges: List<FlowEdgeData>,
  edge: FlowEdgeData,
  allowCycles: Boolean = false,
): List<FlowEdgeData> {
  if (flowValidateConnection(nodes, edges, edge, allowCycles) != null) return edges
  return edges + edge
}

fun flowAutoLayoutDag(
  nodes: List<FlowNodeData>,
  edges: List<FlowEdgeData>,
  horizontalGap: Double = 240.0,
  verticalGap: Double = 110.0,
): List<FlowNodeData> {
  if (nodes.isEmpty()) return emptyList()
  val ids = nodes.map { it.id }.toSet()
  val inDegree = nodes.associate { it.id to 0 }.toMutableMap()
  val outgoing = nodes.associate { it.id to mutableListOf<String>() }.toMutableMap()
  for (edge in edges) {
    if (edge.source in ids && edge.target in ids && edge.source != edge.target) {
      outgoing.getValue(edge.source).add(edge.target)
      inDegree[edge.target] = (inDegree[edge.target] ?: 0) + 1
    }
  }
  val layer = mutableMapOf<String, Int>()
  val queue = ArrayDeque<String>()
  for (node in nodes) {
    if ((inDegree[node.id] ?: 0) == 0) {
      layer[node.id] = 0
      queue.add(node.id)
    }
  }
  val visited = mutableSetOf<String>()
  while (queue.isNotEmpty()) {
    val cur = queue.removeFirst()
    if (!visited.add(cur)) continue
    val curLayer = layer[cur] ?: 0
    for (next in outgoing[cur].orEmpty()) {
      layer[next] = max(layer[next] ?: 0, curLayer + 1)
      val remaining = (inDegree[next] ?: 1) - 1
      inDegree[next] = remaining
      if (remaining <= 0) queue.add(next)
    }
  }
  for (node in nodes) {
    if (node.id !in layer) layer[node.id] = 0
  }
  val grouped = nodes.groupBy { layer[it.id] ?: 0 }
  val positions = mutableMapOf<String, CanvasPoint>()
  for ((col, colNodes) in grouped) {
    colNodes.forEachIndexed { row, node ->
      positions[node.id] = CanvasPoint(x = col * horizontalGap, y = row * verticalGap)
    }
  }
  return nodes.map { node ->
    node.copy(position = positions[node.id] ?: node.position)
  }
}

// ---------------------------------------------------------------------------
// Domain submodule 2: Mind-map tree & layout logic
// ---------------------------------------------------------------------------

const val MIND_MAP_DEFAULT_NODE_WIDTH: Double = 160.0
const val MIND_MAP_DEFAULT_NODE_HEIGHT: Double = 48.0
const val MIND_MAP_DEFAULT_RADIAL_RING: Double = 180.0
const val MIND_MAP_DEFAULT_STEP_X: Double = 220.0
const val MIND_MAP_DEFAULT_STEP_Y: Double = 72.0

data class MindMapNodeData(
  val id: String,
  val text: String,
  val children: List<MindMapNodeData> = emptyList(),
  val collapsed: Boolean = false,
  val color: String? = null,
)

enum class MindMapLayoutMode {
  Radial,
  Horizontal,
  Vertical,
}

data class MindMapEdgeRef(
  val parentId: String,
  val childId: String,
)

data class MindMapLayoutResult(
  val positions: Map<String, CanvasPoint>,
  val edges: List<MindMapEdgeRef>,
  val visibleNodes: List<MindMapNodeData>,
)

fun mindMapFindNode(
  root: MindMapNodeData,
  id: String,
): MindMapNodeData? {
  if (root.id == id) return root
  for (child in root.children) {
    val hit = mindMapFindNode(child, id)
    if (hit != null) return hit
  }
  return null
}

fun mindMapFindParentId(
  root: MindMapNodeData,
  targetId: String,
): String? {
  for (child in root.children) {
    if (child.id == targetId) return root.id
    val nested = mindMapFindParentId(child, targetId)
    if (nested != null) return nested
  }
  return null
}

fun mindMapUpdateNode(
  root: MindMapNodeData,
  id: String,
  updater: (MindMapNodeData) -> MindMapNodeData,
): MindMapNodeData {
  if (root.id == id) return updater(root)
  var changed = false
  val nextChildren =
    root.children.map { child ->
      val updated = mindMapUpdateNode(child, id, updater)
      if (updated !== child) changed = true
      updated
    }
  return if (changed) root.copy(children = nextChildren) else root
}

fun mindMapSetText(
  root: MindMapNodeData,
  id: String,
  text: String,
): MindMapNodeData = mindMapUpdateNode(root, id) { it.copy(text = text) }

fun mindMapToggleCollapsed(
  root: MindMapNodeData,
  id: String,
): MindMapNodeData = mindMapUpdateNode(root, id) { it.copy(collapsed = !it.collapsed) }

fun mindMapAddChild(
  root: MindMapNodeData,
  parentId: String,
  child: MindMapNodeData,
): MindMapNodeData =
  mindMapUpdateNode(root, parentId) { node ->
    node.copy(collapsed = false, children = node.children + child)
  }

fun mindMapAddSibling(
  root: MindMapNodeData,
  nodeId: String,
  sibling: MindMapNodeData,
): MindMapNodeData {
  val parentId = mindMapFindParentId(root, nodeId) ?: return root
  return mindMapUpdateNode(root, parentId) { parent ->
    val idx = parent.children.indexOfFirst { it.id == nodeId }
    val next = parent.children.toMutableList()
    next.add(if (idx >= 0) idx + 1 else next.size, sibling)
    parent.copy(collapsed = false, children = next)
  }
}

fun mindMapRemoveNode(
  root: MindMapNodeData,
  id: String,
): MindMapNodeData {
  if (root.id == id) return root
  var changed = false
  val kept = mutableListOf<MindMapNodeData>()
  for (child in root.children) {
    if (child.id == id) {
      changed = true
      continue
    }
    val next = mindMapRemoveNode(child, id)
    if (next !== child) changed = true
    kept.add(next)
  }
  return if (changed) root.copy(children = kept) else root
}

fun mindMapReparentNode(
  root: MindMapNodeData,
  nodeId: String,
  newParentId: String,
): MindMapNodeData {
  if (root.id == nodeId || nodeId == newParentId) return root
  val moving = mindMapFindNode(root, nodeId) ?: return root
  if (mindMapFindNode(moving, newParentId) != null) return root
  if (mindMapFindNode(root, newParentId) == null) return root
  val stripped = mindMapRemoveNode(root, nodeId)
  return mindMapAddChild(stripped, newParentId, moving)
}

fun computeMindMapRadialLayout(
  root: MindMapNodeData,
  origin: CanvasPoint = CanvasPoint(0.0, 0.0),
  ringSpacing: Double = MIND_MAP_DEFAULT_RADIAL_RING,
  nodeWidth: Double = MIND_MAP_DEFAULT_NODE_WIDTH,
  nodeHeight: Double = MIND_MAP_DEFAULT_NODE_HEIGHT,
): MindMapLayoutResult {
  val positions = linkedMapOf<String, CanvasPoint>()
  val edges = mutableListOf<MindMapEdgeRef>()
  val visible = mutableListOf<MindMapNodeData>()

  positions[root.id] = CanvasPoint(origin.x - nodeWidth / 2.0, origin.y - nodeHeight / 2.0)
  visible.add(root)

  fun place(
    node: MindMapNodeData,
    depth: Int,
    startAngle: Double,
    endAngle: Double,
  ) {
    if (node.collapsed || node.children.isEmpty()) return
    val slice = (endAngle - startAngle) / node.children.size
    node.children.forEachIndexed { idx, child ->
      val childStart = startAngle + slice * idx
      val childEnd = childStart + slice
      val angle = (childStart + childEnd) / 2.0
      val radius = ringSpacing * (depth + 1)
      val cx = origin.x + cos(angle) * radius
      val cy = origin.y + sin(angle) * radius
      positions[child.id] = CanvasPoint(cx - nodeWidth / 2.0, cy - nodeHeight / 2.0)
      edges.add(MindMapEdgeRef(node.id, child.id))
      visible.add(child)
      place(child, depth + 1, childStart, childEnd)
    }
  }

  place(root, 0, 0.0, PI * 2.0)
  return MindMapLayoutResult(positions = positions, edges = edges, visibleNodes = visible)
}

fun computeMindMapTreeLayout(
  root: MindMapNodeData,
  vertical: Boolean = false,
  origin: CanvasPoint = CanvasPoint(0.0, 0.0),
  stepX: Double = MIND_MAP_DEFAULT_STEP_X,
  stepY: Double = MIND_MAP_DEFAULT_STEP_Y,
  nodeWidth: Double = MIND_MAP_DEFAULT_NODE_WIDTH,
  nodeHeight: Double = MIND_MAP_DEFAULT_NODE_HEIGHT,
): MindMapLayoutResult {
  val positions = linkedMapOf<String, CanvasPoint>()
  val edges = mutableListOf<MindMapEdgeRef>()
  val visible = mutableListOf<MindMapNodeData>()
  var leafCursor = 0

  fun writePos(
    node: MindMapNodeData,
    depth: Int,
    cross: Double,
  ) {
    positions[node.id] =
      if (!vertical) {
        CanvasPoint(origin.x + depth * stepX - nodeWidth / 2.0, origin.y + cross - nodeHeight / 2.0)
      } else {
        CanvasPoint(origin.x + cross - nodeWidth / 2.0, origin.y + depth * stepX - nodeHeight / 2.0)
      }
  }

  fun place(
    node: MindMapNodeData,
    depth: Int,
  ): Double {
    visible.add(node)
    if (node.collapsed || node.children.isEmpty()) {
      val cross = leafCursor * stepY
      leafCursor++
      writePos(node, depth, cross)
      return cross
    }
    val childCrosses = mutableListOf<Double>()
    for (child in node.children) {
      childCrosses.add(place(child, depth + 1))
      edges.add(MindMapEdgeRef(node.id, child.id))
    }
    val cross = (childCrosses.first() + childCrosses.last()) / 2.0
    writePos(node, depth, cross)
    return cross
  }

  val rootCross = place(root, 0)
  if (rootCross != 0.0) {
    for (id in positions.keys.toList()) {
      val p = positions.getValue(id)
      positions[id] =
        if (!vertical) {
          CanvasPoint(p.x, p.y - rootCross)
        } else {
          CanvasPoint(p.x - rootCross, p.y)
        }
    }
  }
  return MindMapLayoutResult(positions = positions, edges = edges, visibleNodes = visible)
}

// ---------------------------------------------------------------------------
// Domain submodule 3: Whiteboard geometry & eraser diffing
// ---------------------------------------------------------------------------

enum class WhiteboardStrokeKind {
  Pen,
  Marker,
  Eraser,
}

enum class WhiteboardShapeKind {
  Line,
  Arrow,
  Rect,
  Ellipse,
}

enum class WhiteboardTool {
  Select,
  Pen,
  Marker,
  Eraser,
  Line,
  Arrow,
  Rect,
  Ellipse,
  Sticky,
  Text,
  Connector,
  Laser,
}

data class WhiteboardStrokeData(
  val id: String,
  val kind: WhiteboardStrokeKind,
  val points: List<CanvasPoint>,
  val color: String = whiteboardDefaultStrokeColor(kind),
  val width: Double = whiteboardDefaultStrokeWidth(kind),
)

data class WhiteboardShapeData(
  val id: String,
  val kind: WhiteboardShapeKind,
  val from: CanvasPoint,
  val to: CanvasPoint,
  val stroke: String = "#1f2937",
  val strokeWidth: Double = 2.0,
  val fill: String? = null,
)

data class WhiteboardStickyNoteData(
  val id: String,
  val position: CanvasPoint,
  val width: Double = 160.0,
  val height: Double = 120.0,
  val text: String = "",
  val background: String = "#fef08a",
  val color: String = "#1f2937",
)

data class WhiteboardConnectorData(
  val id: String,
  val fromId: String,
  val toId: String,
  val color: String = "#475569",
  val label: String? = null,
)

data class WhiteboardCollaboratorCursor(
  val userId: String,
  val name: String,
  val position: CanvasPoint,
  val color: String = "#2563eb",
)

fun whiteboardDefaultStrokeWidth(kind: WhiteboardStrokeKind): Double =
  when (kind) {
    WhiteboardStrokeKind.Pen -> 2.0
    WhiteboardStrokeKind.Marker -> 14.0
    WhiteboardStrokeKind.Eraser -> 24.0
  }

fun whiteboardDefaultStrokeColor(kind: WhiteboardStrokeKind): String =
  when (kind) {
    WhiteboardStrokeKind.Pen -> "#1f2937"
    WhiteboardStrokeKind.Marker -> "rgba(250, 204, 21, 0.55)"
    WhiteboardStrokeKind.Eraser -> "rgba(255, 255, 255, 0.6)"
  }

fun whiteboardBuildStrokePath(points: List<CanvasPoint>): String {
  if (points.isEmpty()) return ""
  if (points.size == 1) return "M ${points[0].x} ${points[0].y}"
  if (points.size == 2) return "M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}"
  val sb = StringBuilder("M ${points[0].x} ${points[0].y}")
  for (i in 1 until points.lastIndex) {
    val p = points[i]
    val next = points[i + 1]
    val midX = (p.x + next.x) / 2.0
    val midY = (p.y + next.y) / 2.0
    sb.append(" Q ${p.x} ${p.y} $midX $midY")
  }
  val last = points.last()
  sb.append(" L ${last.x} ${last.y}")
  return sb.toString()
}

fun whiteboardShapeBounds(shape: WhiteboardShapeData): CanvasBounds = canvasBoundsFromPoints(shape.from, shape.to)

fun whiteboardBuildShapePath(shape: WhiteboardShapeData): String {
  val from = shape.from
  val to = shape.to
  return when (shape.kind) {
    WhiteboardShapeKind.Line -> "M ${from.x} ${from.y} L ${to.x} ${to.y}"
    WhiteboardShapeKind.Arrow -> {
      val dx = to.x - from.x
      val dy = to.y - from.y
      val len = max(1e-9, hypot2(dx, dy))
      val ux = dx / len
      val uy = dy / len
      val barb = 12.0
      val angle = PI / 7.0
      val cosA = cos(angle)
      val sinA = sin(angle)
      val leftX = to.x - barb * (ux * cosA - uy * sinA)
      val leftY = to.y - barb * (uy * cosA + ux * sinA)
      val rightX = to.x - barb * (ux * cosA + uy * sinA)
      val rightY = to.y - barb * (uy * cosA - ux * sinA)
      "M ${from.x} ${from.y} L ${to.x} ${to.y} M $leftX $leftY L ${to.x} ${to.y} L $rightX $rightY"
    }
    WhiteboardShapeKind.Rect -> {
      val b = whiteboardShapeBounds(shape)
      "M ${b.x} ${b.y} h ${b.width} v ${b.height} h ${-b.width} Z"
    }
    WhiteboardShapeKind.Ellipse -> {
      val b = whiteboardShapeBounds(shape)
      val rx = b.width / 2.0
      val ry = b.height / 2.0
      val cx = b.x + rx
      val cy = b.y + ry
      "M ${cx - rx} $cy a $rx $ry 0 1 0 ${rx * 2.0} 0 a $rx $ry 0 1 0 ${-rx * 2.0} 0 Z"
    }
  }
}

fun whiteboardSegmentsIntersect(
  a1: CanvasPoint,
  a2: CanvasPoint,
  b1: CanvasPoint,
  b2: CanvasPoint,
): Boolean {
  fun ccw(
    p: CanvasPoint,
    q: CanvasPoint,
    r: CanvasPoint,
  ): Double = (r.y - p.y) * (q.x - p.x) - (q.y - p.y) * (r.x - p.x)

  fun onSegment(
    p: CanvasPoint,
    q: CanvasPoint,
    r: CanvasPoint,
  ): Boolean =
    min(p.x, r.x) <= q.x &&
      q.x <= max(p.x, r.x) &&
      min(p.y, r.y) <= q.y &&
      q.y <= max(p.y, r.y)

  val d1 = ccw(b1, b2, a1)
  val d2 = ccw(b1, b2, a2)
  val d3 = ccw(a1, a2, b1)
  val d4 = ccw(a1, a2, b2)
  if (((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0)) &&
    ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0))
  ) {
    return true
  }
  if (d1 == 0.0 && onSegment(b1, a1, b2)) return true
  if (d2 == 0.0 && onSegment(b1, a2, b2)) return true
  if (d3 == 0.0 && onSegment(a1, b1, a2)) return true
  if (d4 == 0.0 && onSegment(a1, b2, a2)) return true
  return false
}

fun whiteboardStrokeIntersectsPath(
  eraser: WhiteboardStrokeData,
  target: WhiteboardStrokeData,
): Boolean {
  if (eraser.kind != WhiteboardStrokeKind.Eraser) return false
  if (eraser.points.size < 2 || target.points.size < 2) return false
  for (i in 0 until eraser.points.lastIndex) {
    val e1 = eraser.points[i]
    val e2 = eraser.points[i + 1]
    for (j in 0 until target.points.lastIndex) {
      if (whiteboardSegmentsIntersect(e1, e2, target.points[j], target.points[j + 1])) return true
    }
  }
  return false
}

fun whiteboardApplyEraserStrokes(strokes: List<WhiteboardStrokeData>): List<WhiteboardStrokeData> {
  val surviving = mutableListOf<WhiteboardStrokeData>()
  for (stroke in strokes) {
    if (stroke.kind == WhiteboardStrokeKind.Eraser) {
      for (i in surviving.lastIndex downTo 0) {
        if (whiteboardStrokeIntersectsPath(stroke, surviving[i])) {
          surviving.removeAt(i)
        }
      }
    } else {
      surviving.add(stroke)
    }
  }
  return surviving
}
