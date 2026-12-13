package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.math.tan

// ---------------------------------------------------------------------------
// Shared internal color & numeric formatting helpers (KMP safe)
// ---------------------------------------------------------------------------

internal fun parseStudioColor(
  raw: String?,
  fallback: Color,
): Color {
  if (raw.isNullOrBlank()) return fallback
  val trimmed = raw.trim()
  if (trimmed.startsWith("#")) {
    val hex = trimmed.drop(1)
    return when (hex.length) {
      3 -> {
        val r = hex[0].digitToIntOrNull(16) ?: return fallback
        val g = hex[1].digitToIntOrNull(16) ?: return fallback
        val b = hex[2].digitToIntOrNull(16) ?: return fallback
        Color((r * 17) / 255f, (g * 17) / 255f, (b * 17) / 255f, 1f)
      }
      6 -> {
        val rgb = hex.toLongOrNull(16) ?: return fallback
        Color(0xff000000L or rgb)
      }
      8 -> {
        val argb = hex.toLongOrNull(16) ?: return fallback
        Color(argb)
      }
      else -> fallback
    }
  }
  if (trimmed.startsWith("rgba(") && trimmed.endsWith(")")) {
    val parts = trimmed.removePrefix("rgba(").removeSuffix(")").split(",")
    if (parts.size == 4) {
      val r = parts[0].trim().toFloatOrNull() ?: return fallback
      val g = parts[1].trim().toFloatOrNull() ?: return fallback
      val b = parts[2].trim().toFloatOrNull() ?: return fallback
      val a = parts[3].trim().toFloatOrNull() ?: return fallback
      return Color(
        (r / 255f).coerceIn(0f, 1f),
        (g / 255f).coerceIn(0f, 1f),
        (b / 255f).coerceIn(0f, 1f),
        a.coerceIn(0f, 1f),
      )
    }
  }
  return fallback
}

internal fun formatStudioDecimal(
  value: Double,
  decimals: Int = 2,
): String {
  if (!value.isFinite()) return "0"
  if (decimals <= 0) return value.roundToInt().toString()
  var factor = 1.0
  repeat(decimals) { factor *= 10.0 }
  val scaled = (value * factor).roundToInt()
  val sign = if (scaled < 0) "-" else ""
  val absScaled = abs(scaled)
  val intPart = absScaled / factor.toInt()
  val fracPart = (absScaled % factor.toInt()).toString().padStart(decimals, '0')
  return "$sign$intPart.$fracPart"
}

private fun DrawScope.drawSmoothPolyline(
  points: List<Offset>,
  color: Color,
  strokeWidth: Float,
) {
  if (points.isEmpty()) return
  if (points.size == 1) {
    drawCircle(color = color, radius = max(1f, strokeWidth / 2f), center = points[0])
    return
  }
  val path = Path()
  path.moveTo(points[0].x, points[0].y)
  if (points.size == 2) {
    path.lineTo(points[1].x, points[1].y)
  } else {
    var prevX = points[0].x
    var prevY = points[0].y
    for (i in 1 until points.lastIndex) {
      val cx = points[i].x
      val cy = points[i].y
      val midX = (cx + points[i + 1].x) / 2f
      val midY = (cy + points[i + 1].y) / 2f
      val c1x = prevX + (2f / 3f) * (cx - prevX)
      val c1y = prevY + (2f / 3f) * (cy - prevY)
      val c2x = midX + (2f / 3f) * (cx - midX)
      val c2y = midY + (2f / 3f) * (cy - midY)
      path.cubicTo(c1x, c1y, c2x, c2y, midX, midY)
      prevX = midX
      prevY = midY
    }
    path.lineTo(points.last().x, points.last().y)
  }
  drawPath(
    path = path,
    color = color,
    style = Stroke(width = strokeWidth, cap = StrokeCap.Round, join = StrokeJoin.Round),
  )
}

// ===========================================================================
// 1. canvas-engine-{fw}: Vector document engine + MoleculeCanvasEngineView
// ===========================================================================

enum class VectorBlendMode(
  val wire: String,
) {
  Normal("normal"),
  Multiply("multiply"),
  Screen("screen"),
  Overlay("overlay"),
  Darken("darken"),
  Lighten("lighten"),
  ColorDodge("color-dodge"),
  ColorBurn("color-burn"),
  HardLight("hard-light"),
  SoftLight("soft-light"),
  Difference("difference"),
  Exclusion("exclusion"),
  Hue("hue"),
  Saturation("saturation"),
  Color("color"),
  Luminosity("luminosity"),
}

data class VectorTransform(
  val rotation: Double = 0.0,
  val scaleX: Double = 1.0,
  val scaleY: Double = 1.0,
)

data class VectorStyle(
  val fill: String? = "#3b82f6",
  val stroke: String? = "#1e293b",
  val strokeWidth: Double = 2.0,
  val opacity: Double = 1.0,
  val blendMode: VectorBlendMode = VectorBlendMode.Normal,
)

sealed interface VectorElement {
  val id: String
  val style: VectorStyle
  val transform: VectorTransform

  data class VectorRect(
    override val id: String,
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
    val cornerRadius: Double = 0.0,
    override val style: VectorStyle = VectorStyle(),
    override val transform: VectorTransform = VectorTransform(),
  ) : VectorElement

  data class VectorEllipse(
    override val id: String,
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
    override val style: VectorStyle = VectorStyle(),
    override val transform: VectorTransform = VectorTransform(),
  ) : VectorElement

  data class VectorLine(
    override val id: String,
    val x1: Double,
    val y1: Double,
    val x2: Double,
    val y2: Double,
    override val style: VectorStyle = VectorStyle(fill = null),
    override val transform: VectorTransform = VectorTransform(),
  ) : VectorElement

  data class VectorPath(
    override val id: String,
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
    val d: String,
    override val style: VectorStyle = VectorStyle(fill = null),
    override val transform: VectorTransform = VectorTransform(),
  ) : VectorElement

  data class VectorText(
    override val id: String,
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
    val text: String,
    val fontSize: Double = 16.0,
    val fontFamily: String? = null,
    val fontWeight: String? = null,
    override val style: VectorStyle = VectorStyle(fill = "#0f172a", stroke = null),
    override val transform: VectorTransform = VectorTransform(),
  ) : VectorElement

  data class VectorGroup(
    override val id: String,
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
    val children: List<VectorElement>,
    override val style: VectorStyle = VectorStyle(fill = null, stroke = null),
    override val transform: VectorTransform = VectorTransform(),
  ) : VectorElement
}

data class CanvasDocument(
  val width: Double = 800.0,
  val height: Double = 600.0,
  val layers: List<VectorElement> = emptyList(),
)

fun vectorElementBounds(element: VectorElement): CanvasBounds =
  when (element) {
    is VectorElement.VectorLine -> {
      val x = min(element.x1, element.x2)
      val y = min(element.y1, element.y2)
      CanvasBounds(x, y, abs(element.x2 - element.x1), abs(element.y2 - element.y1))
    }
    is VectorElement.VectorRect -> CanvasBounds(element.x, element.y, element.width, element.height)
    is VectorElement.VectorEllipse -> CanvasBounds(element.x, element.y, element.width, element.height)
    is VectorElement.VectorPath -> CanvasBounds(element.x, element.y, element.width, element.height)
    is VectorElement.VectorText -> CanvasBounds(element.x, element.y, element.width, element.height)
    is VectorElement.VectorGroup -> CanvasBounds(element.x, element.y, element.width, element.height)
  }

fun vectorCombinedBounds(elements: List<VectorElement>): CanvasBounds {
  if (elements.isEmpty()) return CanvasBounds(0.0, 0.0, 0.0, 0.0)
  var acc = vectorElementBounds(elements.first())
  for (i in 1 until elements.size) {
    acc = canvasUnionBounds(acc, vectorElementBounds(elements[i]))
  }
  return acc
}

fun vectorTranslateElement(
  element: VectorElement,
  dx: Double,
  dy: Double,
): VectorElement =
  when (element) {
    is VectorElement.VectorLine ->
      element.copy(
        x1 = element.x1 + dx,
        y1 = element.y1 + dy,
        x2 = element.x2 + dx,
        y2 = element.y2 + dy,
      )
    is VectorElement.VectorRect -> element.copy(x = element.x + dx, y = element.y + dy)
    is VectorElement.VectorEllipse -> element.copy(x = element.x + dx, y = element.y + dy)
    is VectorElement.VectorPath -> element.copy(x = element.x + dx, y = element.y + dy)
    is VectorElement.VectorText -> element.copy(x = element.x + dx, y = element.y + dy)
    is VectorElement.VectorGroup ->
      element.copy(
        x = element.x + dx,
        y = element.y + dy,
        children = element.children.map { vectorTranslateElement(it, dx, dy) },
      )
  }

fun alignVectorLayers(
  layers: List<VectorElement>,
  selection: Set<String>,
  mode: CanvasAlignMode,
): List<VectorElement> {
  val selected = layers.filter { it.id in selection }
  if (selected.size < 2) return layers
  val env = vectorCombinedBounds(selected)
  return layers.map { layer ->
    if (layer.id !in selection) {
      layer
    } else {
      val b = vectorElementBounds(layer)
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
      vectorTranslateElement(layer, dx, dy)
    }
  }
}

fun distributeVectorLayers(
  layers: List<VectorElement>,
  selection: Set<String>,
  axis: CanvasDistributeAxis,
): List<VectorElement> {
  val selected = layers.filter { it.id in selection }
  if (selected.size < 3) return layers
  val ordered =
    selected.sortedBy { el ->
      val b = vectorElementBounds(el)
      if (axis == CanvasDistributeAxis.Horizontal) b.x else b.y
    }
  val first = vectorElementBounds(ordered.first())
  val last = vectorElementBounds(ordered.last())
  val totalSpan =
    if (axis == CanvasDistributeAxis.Horizontal) last.right - first.x else last.bottom - first.y
  val occupied =
    ordered.sumOf { el ->
      val b = vectorElementBounds(el)
      if (axis == CanvasDistributeAxis.Horizontal) b.width else b.height
    }
  val gap = (totalSpan - occupied) / (ordered.size - 1)
  val offsets = mutableMapOf<String, Double>()
  var cursor = if (axis == CanvasDistributeAxis.Horizontal) first.right else first.bottom
  for (i in 1 until ordered.lastIndex) {
    val el = ordered[i]
    val b = vectorElementBounds(el)
    val desired = cursor + gap
    val current = if (axis == CanvasDistributeAxis.Horizontal) b.x else b.y
    offsets[el.id] = desired - current
    cursor = desired + if (axis == CanvasDistributeAxis.Horizontal) b.width else b.height
  }
  return layers.map { layer ->
    val delta = offsets[layer.id] ?: return@map layer
    if (axis == CanvasDistributeAxis.Horizontal) {
      vectorTranslateElement(layer, delta, 0.0)
    } else {
      vectorTranslateElement(layer, 0.0, delta)
    }
  }
}

fun groupVectorLayers(
  layers: List<VectorElement>,
  selection: Set<String>,
  groupId: String,
): Pair<List<VectorElement>, String?> {
  val selectedIndices = layers.indices.filter { layers[it].id in selection }
  if (selectedIndices.size < 2) return layers to null
  val children = selectedIndices.map { layers[it] }
  val env = vectorCombinedBounds(children)
  val group =
    VectorElement.VectorGroup(
      id = groupId,
      x = env.x,
      y = env.y,
      width = env.width,
      height = env.height,
      children = children,
    )
  val topIndex = selectedIndices.last()
  val remaining = mutableListOf<VectorElement>()
  layers.forEachIndexed { idx, el ->
    if (idx == topIndex) {
      remaining.add(group)
    } else if (el.id !in selection) {
      remaining.add(el)
    }
  }
  return remaining to groupId
}

fun ungroupVectorLayer(
  layers: List<VectorElement>,
  groupId: String,
): Pair<List<VectorElement>, Set<String>> {
  val idx = layers.indexOfFirst { it.id == groupId && it is VectorElement.VectorGroup }
  if (idx == -1) return layers to emptySet()
  val group = layers[idx] as VectorElement.VectorGroup
  val next = layers.toMutableList()
  next.removeAt(idx)
  next.addAll(idx, group.children)
  return next to group.children.map { it.id }.toSet()
}

class CanvasEngineController(
  initialDocument: CanvasDocument = CanvasDocument(),
  initialSelection: Set<String> = emptySet(),
  val snapToGrid: Boolean = true,
  val gridSize: Double = 8.0,
  historyLimit: Int = 100,
) {
  var document by mutableStateOf(initialDocument)
    private set
  var selection by mutableStateOf(initialSelection)
    private set
  var version by mutableIntStateOf(0)
    private set

  private val history = CanvasHistoryStack<CanvasDocument>(historyLimit)
  private var groupCounter = 0

  val canUndo: Boolean get() = history.canUndo
  val canRedo: Boolean get() = history.canRedo

  private fun commit(next: CanvasDocument) {
    history.push(document)
    document = next
    version++
  }

  fun select(
    ids: Set<String>,
    additive: Boolean = false,
  ) {
    val existing = document.layers.map { it.id }.toSet()
    val valid = ids.filter { it in existing }.toSet()
    selection = if (additive) selection + valid else valid
  }

  fun toggleSelection(id: String) {
    if (document.layers.none { it.id == id }) return
    selection = if (id in selection) selection - id else selection + id
  }

  fun selectMarquee(
    box: CanvasBounds,
    additive: Boolean = false,
  ): Set<String> {
    val hits =
      document.layers
        .filter { canvasRectsIntersect(vectorElementBounds(it), box) }
        .map { it.id }
        .toSet()
    selection = if (additive) selection + hits else hits
    return selection
  }

  fun moveSelected(
    dx: Double,
    dy: Double,
  ) {
    if (selection.isEmpty()) return
    val sdx = if (snapToGrid) snapScalarToGrid(dx, gridSize) else dx
    val sdy = if (snapToGrid) snapScalarToGrid(dy, gridSize) else dy
    commit(
      document.copy(
        layers =
          document.layers.map { el ->
            if (el.id in selection) vectorTranslateElement(el, sdx, sdy) else el
          },
      ),
    )
  }

  fun align(mode: CanvasAlignMode): Boolean {
    if (selection.size < 2) return false
    commit(document.copy(layers = alignVectorLayers(document.layers, selection, mode)))
    return true
  }

  fun distribute(axis: CanvasDistributeAxis): Boolean {
    if (selection.size < 3) return false
    commit(document.copy(layers = distributeVectorLayers(document.layers, selection, axis)))
    return true
  }

  fun group(): String? {
    if (selection.size < 2) return null
    groupCounter++
    val (nextLayers, createdId) = groupVectorLayers(document.layers, selection, "group-$groupCounter")
    if (createdId == null) return null
    commit(document.copy(layers = nextLayers))
    selection = setOf(createdId)
    return createdId
  }

  fun ungroup(): Boolean {
    val targetGroup =
      document.layers.firstOrNull { it.id in selection && it is VectorElement.VectorGroup } ?: return false
    val (nextLayers, childIds) = ungroupVectorLayer(document.layers, targetGroup.id)
    commit(document.copy(layers = nextLayers))
    selection = childIds
    return true
  }

  fun undo(): Boolean {
    val previous = history.undo(document) ?: return false
    document = previous
    val valid = document.layers.map { it.id }.toSet()
    selection = selection.filter { it in valid }.toSet()
    version++
    return true
  }

  fun redo(): Boolean {
    val next = history.redo(document) ?: return false
    document = next
    val valid = document.layers.map { it.id }.toSet()
    selection = selection.filter { it in valid }.toSet()
    version++
    return true
  }
}

private fun DrawScope.drawVectorElement(
  element: VectorElement,
  selected: Boolean,
  selectionColor: Color,
  defaultFill: Color,
  defaultStroke: Color,
) {
  val alpha =
    element.style.opacity
      .coerceIn(0.0, 1.0)
      .toFloat()
  val fill = element.style.fill?.let { parseStudioColor(it, defaultFill).copy(alpha = alpha) }
  val stroke = element.style.stroke?.let { parseStudioColor(it, defaultStroke).copy(alpha = alpha) }
  val strokeWidth =
    element.style.strokeWidth
      .toFloat()
      .coerceAtLeast(1f)
  val bounds = vectorElementBounds(element)

  rotate(
    degrees = element.transform.rotation.toFloat(),
    pivot = Offset(bounds.centerX.toFloat(), bounds.centerY.toFloat()),
  ) {
    when (element) {
      is VectorElement.VectorRect -> {
        val r = element.cornerRadius.toFloat()
        if (fill != null) {
          drawRoundRect(
            color = fill,
            topLeft = Offset(element.x.toFloat(), element.y.toFloat()),
            size = Size(element.width.toFloat(), element.height.toFloat()),
            cornerRadius = CornerRadius(r, r),
          )
        }
        if (stroke != null) {
          drawRoundRect(
            color = stroke,
            topLeft = Offset(element.x.toFloat(), element.y.toFloat()),
            size = Size(element.width.toFloat(), element.height.toFloat()),
            cornerRadius = CornerRadius(r, r),
            style = Stroke(width = strokeWidth),
          )
        }
      }
      is VectorElement.VectorEllipse -> {
        if (fill != null) {
          drawOval(
            color = fill,
            topLeft = Offset(element.x.toFloat(), element.y.toFloat()),
            size = Size(element.width.toFloat(), element.height.toFloat()),
          )
        }
        if (stroke != null) {
          drawOval(
            color = stroke,
            topLeft = Offset(element.x.toFloat(), element.y.toFloat()),
            size = Size(element.width.toFloat(), element.height.toFloat()),
            style = Stroke(width = strokeWidth),
          )
        }
      }
      is VectorElement.VectorLine -> {
        drawLine(
          color = stroke ?: defaultStroke,
          start = Offset(element.x1.toFloat(), element.y1.toFloat()),
          end = Offset(element.x2.toFloat(), element.y2.toFloat()),
          strokeWidth = strokeWidth,
          cap = StrokeCap.Round,
        )
      }
      is VectorElement.VectorPath -> {
        drawRect(
          color = stroke ?: defaultStroke,
          topLeft = Offset(element.x.toFloat(), element.y.toFloat()),
          size = Size(element.width.toFloat(), element.height.toFloat()),
          style = Stroke(width = strokeWidth),
        )
      }
      is VectorElement.VectorText -> {
        drawRect(
          color = (fill ?: defaultFill).copy(alpha = 0.15f),
          topLeft = Offset(element.x.toFloat(), element.y.toFloat()),
          size = Size(element.width.toFloat(), element.height.toFloat()),
        )
      }
      is VectorElement.VectorGroup -> {
        for (child in element.children) {
          drawVectorElement(child, false, selectionColor, defaultFill, defaultStroke)
        }
      }
    }
  }
  if (selected) {
    drawRect(
      color = selectionColor,
      topLeft = Offset(bounds.x.toFloat(), bounds.y.toFloat()),
      size = Size(max(1f, bounds.width.toFloat()), max(1f, bounds.height.toFloat())),
      style =
        Stroke(
          width = 2f,
          pathEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 4f), 0f),
        ),
    )
  }
}

@Composable
fun MoleculeCanvasEngineView(
  controller: CanvasEngineController,
  modifier: Modifier = Modifier,
  showGrid: Boolean = controller.snapToGrid,
  canvasHeight: Dp = 200.dp,
  onDocumentChange: (CanvasDocument) -> Unit = {},
  onSelectionChange: (Set<String>) -> Unit = {},
) {
  val surfaceLabel = t("canvasEngine.aria.surface", "Vector canvas editor")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val onSurface = MaterialTheme.colorScheme.onSurface

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = surfaceLabel },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      OutlinedButton(
        onClick = { if (controller.undo()) onDocumentChange(controller.document) },
        enabled = controller.canUndo,
      ) { Text("Undo") }
      OutlinedButton(
        onClick = { if (controller.redo()) onDocumentChange(controller.document) },
        enabled = controller.canRedo,
      ) { Text("Redo") }
      OutlinedButton(
        onClick = { if (controller.align(CanvasAlignMode.Left)) onDocumentChange(controller.document) },
        enabled = controller.selection.size >= 2,
      ) { Text("Align Left") }
      OutlinedButton(
        onClick = { if (controller.distribute(CanvasDistributeAxis.Horizontal)) onDocumentChange(controller.document) },
        enabled = controller.selection.size >= 3,
      ) { Text("Distribute H") }
      OutlinedButton(
        onClick = {
          if (controller.group() != null) {
            onDocumentChange(controller.document)
            onSelectionChange(controller.selection)
          }
        },
        enabled = controller.selection.size >= 2,
      ) { Text("Group") }
      OutlinedButton(
        onClick = {
          if (controller.ungroup()) {
            onDocumentChange(controller.document)
            onSelectionChange(controller.selection)
          }
        },
        enabled = controller.document.layers.any { it.id in controller.selection && it is VectorElement.VectorGroup },
      ) { Text("Ungroup") }
    }

    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      for (layer in controller.document.layers) {
        FilterChip(
          selected = layer.id in controller.selection,
          onClick = {
            controller.toggleSelection(layer.id)
            onSelectionChange(controller.selection)
          },
          label = { Text(layer.id) },
        )
      }
    }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .testTag("canvas-engine-surface"),
    ) {
      if (showGrid && controller.gridSize > 0.0) {
        val step = (controller.gridSize * 2.0).toFloat().coerceAtLeast(8f)
        var gx = 0f
        while (gx <= size.width) {
          drawLine(outline.copy(alpha = 0.35f), Offset(gx, 0f), Offset(gx, size.height), 1f)
          gx += step
        }
        var gy = 0f
        while (gy <= size.height) {
          drawLine(outline.copy(alpha = 0.35f), Offset(0f, gy), Offset(size.width, gy), 1f)
          gy += step
        }
      }
      for (layer in controller.document.layers) {
        drawVectorElement(
          element = layer,
          selected = layer.id in controller.selection,
          selectionColor = primary,
          defaultFill = primary,
          defaultStroke = onSurface,
        )
      }
    }
  }
}

// ===========================================================================
// 2. feature-canvas-{fw}: Vector drawing tools + MoleculeFeatureCanvas
// ===========================================================================

enum class FeatureCanvasTool(
  val label: String,
) {
  Select("Select"),
  Rect("Rect"),
  Ellipse("Ellipse"),
  Line("Line"),
  Pen("Pen"),
  Text("Text"),
  Pan("Pan"),
}

class FeatureCanvasController(
  val engine: CanvasSceneEngine = CanvasSceneEngine(),
  initialTool: FeatureCanvasTool = FeatureCanvasTool.Select,
) {
  var activeTool by mutableStateOf(initialTool)
    private set
  var strokeColor by mutableStateOf("#1f2937")
  var fillColor by mutableStateOf("#3b82f6")
  var strokeWidth by mutableDoubleStateOf(2.0)
  var textDraft by mutableStateOf("Label")
  var alignmentGuides by mutableStateOf<List<CanvasAlignmentGuide>>(emptyList())
    private set
  var revision by mutableIntStateOf(0)
    private set

  private var shapeCounter = 0

  val sceneState: CanvasSceneState get() = engine.state

  fun selectTool(tool: FeatureCanvasTool) {
    activeTool = tool
  }

  fun createShapeAt(
    origin: CanvasPoint,
    end: CanvasPoint = CanvasPoint(origin.x + 80.0, origin.y + 48.0),
    penPoints: List<CanvasPoint> = listOf(origin, end),
  ): CanvasSceneItem? {
    shapeCounter++
    val bounds = canvasBoundsFromPoints(origin, end)
    val item =
      when (activeTool) {
        FeatureCanvasTool.Rect ->
          CanvasSceneItem(
            id = "rect-$shapeCounter",
            kind = CanvasItemKind.Rect,
            x = bounds.x,
            y = bounds.y,
            width = max(16.0, bounds.width),
            height = max(16.0, bounds.height),
            fill = fillColor,
            stroke = strokeColor,
            strokeWidth = strokeWidth,
          )
        FeatureCanvasTool.Ellipse ->
          CanvasSceneItem(
            id = "ellipse-$shapeCounter",
            kind = CanvasItemKind.Ellipse,
            x = bounds.x,
            y = bounds.y,
            width = max(16.0, bounds.width),
            height = max(16.0, bounds.height),
            fill = fillColor,
            stroke = strokeColor,
            strokeWidth = strokeWidth,
          )
        FeatureCanvasTool.Line ->
          CanvasSceneItem(
            id = "line-$shapeCounter",
            kind = CanvasItemKind.Line,
            x = bounds.x,
            y = bounds.y,
            width = max(1.0, bounds.width),
            height = max(1.0, bounds.height),
            fill = null,
            stroke = strokeColor,
            strokeWidth = strokeWidth,
            points = listOf(origin, end),
          )
        FeatureCanvasTool.Pen ->
          CanvasSceneItem(
            id = "pen-$shapeCounter",
            kind = CanvasItemKind.Path,
            x = bounds.x,
            y = bounds.y,
            width = max(1.0, bounds.width),
            height = max(1.0, bounds.height),
            fill = null,
            stroke = strokeColor,
            strokeWidth = strokeWidth,
            points = penPoints,
          )
        FeatureCanvasTool.Text ->
          CanvasSceneItem(
            id = "text-$shapeCounter",
            kind = CanvasItemKind.Text,
            x = origin.x,
            y = origin.y,
            width = max(64.0, textDraft.length * 9.0),
            height = 28.0,
            fill = strokeColor,
            stroke = null,
            text = textDraft,
          )
        FeatureCanvasTool.Select, FeatureCanvasTool.Pan -> return null
      }
    val added = engine.addItem(item)
    engine.select(setOf(added.id))
    revision++
    return added
  }

  fun panBy(
    dx: Double,
    dy: Double,
  ) {
    engine.pan(CanvasPoint(dx, dy))
    revision++
  }

  fun zoomBy(
    factor: Double,
    focal: CanvasPoint = CanvasPoint(150.0, 100.0),
  ) {
    engine.zoom(factor, focal)
    revision++
  }

  fun moveSelection(
    dx: Double,
    dy: Double,
  ) {
    val snap = engine.moveSelected(dx, dy)
    alignmentGuides = snap.guides
    revision++
  }

  fun applyInspectorToSelection() {
    val ids = engine.state.selection.toList()
    for (id in ids) {
      engine.updateItem(id) {
        it.copy(fill = fillColor, stroke = strokeColor, strokeWidth = strokeWidth)
      }
    }
    revision++
  }

  fun undo(): Boolean {
    val changed = engine.undo()
    if (changed) revision++
    return changed
  }

  fun redo(): Boolean {
    val changed = engine.redo()
    if (changed) revision++
    return changed
  }
}

@Composable
fun MoleculeFeatureCanvas(
  controller: FeatureCanvasController,
  modifier: Modifier = Modifier,
  canvasHeight: Dp = 200.dp,
  onStateChange: (CanvasSceneState) -> Unit = {},
) {
  val surfaceLabel = t("canvas.aria.surface", "Canvas surface")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val onSurface = MaterialTheme.colorScheme.onSurface
  val swatchColors = listOf("#1f2937", "#3b82f6", "#ef4444", "#10b981", "#f59e0b")
  val revisionKey = controller.revision

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = surfaceLabel },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (tool in FeatureCanvasTool.entries) {
        FilterChip(
          selected = controller.activeTool == tool,
          onClick = { controller.selectTool(tool) },
          label = { Text(tool.label) },
        )
      }
    }

    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text("Stroke:", style = MaterialTheme.typography.labelMedium)
      for (hex in swatchColors) {
        Box(
          modifier =
            Modifier
              .size(20.dp)
              .clip(CircleShape)
              .background(parseStudioColor(hex, onSurface))
              .border(
                width = if (controller.strokeColor == hex) 2.dp else 1.dp,
                color = if (controller.strokeColor == hex) primary else outline,
                shape = CircleShape,
              ).clickable {
                controller.strokeColor = hex
                controller.applyInspectorToSelection()
                onStateChange(controller.sceneState)
              }.testTag("stroke-swatch-$hex"),
        )
      }
      Text("Width: ${formatStudioDecimal(controller.strokeWidth, 1)}", style = MaterialTheme.typography.labelMedium)
      OutlinedButton(onClick = {
        controller.createShapeAt(CanvasPoint(24.0 + (revisionKey % 5) * 18.0, 24.0))
        onStateChange(controller.sceneState)
      }) { Text("Add Shape") }
      Text("Items: ${controller.sceneState.items.size}", style = MaterialTheme.typography.labelMedium)
    }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .pointerInput(controller.activeTool, revisionKey) {
            detectTapGestures { offset ->
              val world = controller.engine.screenToWorld(CanvasPoint(offset.x.toDouble(), offset.y.toDouble()))
              if (controller.activeTool == FeatureCanvasTool.Select) {
                val hit = controller.engine.hitTest(world)
                if (hit != null) controller.engine.select(setOf(hit.id)) else controller.engine.clearSelection()
                onStateChange(controller.sceneState)
              } else if (controller.activeTool != FeatureCanvasTool.Pan) {
                controller.createShapeAt(world)
                onStateChange(controller.sceneState)
              }
            }
          }.pointerInput(controller.activeTool) {
            detectDragGestures { change, dragAmount ->
              change.consume()
              if (controller.activeTool == FeatureCanvasTool.Pan) {
                controller.panBy(dragAmount.x.toDouble(), dragAmount.y.toDouble())
                onStateChange(controller.sceneState)
              }
            }
          }.testTag("feature-canvas-surface"),
    ) {
      val state = controller.sceneState
      for (item in state.items.filter { it.visible }.sortedBy { it.zIndex }) {
        val topLeft = worldToScreen(CanvasPoint(item.x, item.y), state.viewport)
        val w = (item.width * state.viewport.zoom).toFloat()
        val h = (item.height * state.viewport.zoom).toFloat()
        val fill = item.fill?.let { parseStudioColor(it, primary).copy(alpha = item.opacity.toFloat().coerceIn(0f, 1f)) }
        val stroke = item.stroke?.let { parseStudioColor(it, onSurface).copy(alpha = item.opacity.toFloat().coerceIn(0f, 1f)) }
        val sw = max(1f, (item.strokeWidth * state.viewport.zoom).toFloat())
        when (item.kind) {
          CanvasItemKind.Rect, CanvasItemKind.Text, CanvasItemKind.Group -> {
            if (fill != null) {
              drawRect(fill, Offset(topLeft.x.toFloat(), topLeft.y.toFloat()), Size(w, h))
            }
            if (stroke != null) {
              drawRect(stroke, Offset(topLeft.x.toFloat(), topLeft.y.toFloat()), Size(w, h), style = Stroke(sw))
            }
          }
          CanvasItemKind.Ellipse -> {
            if (fill != null) {
              drawOval(fill, Offset(topLeft.x.toFloat(), topLeft.y.toFloat()), Size(w, h))
            }
            if (stroke != null) {
              drawOval(stroke, Offset(topLeft.x.toFloat(), topLeft.y.toFloat()), Size(w, h), style = Stroke(sw))
            }
          }
          CanvasItemKind.Line, CanvasItemKind.Path -> {
            val pts =
              item.points.map { p ->
                val s = worldToScreen(p, state.viewport)
                Offset(s.x.toFloat(), s.y.toFloat())
              }
            drawSmoothPolyline(pts, stroke ?: onSurface, sw)
          }
        }
        if (item.id in state.selection) {
          drawRect(
            color = primary,
            topLeft = Offset(topLeft.x.toFloat() - 2f, topLeft.y.toFloat() - 2f),
            size = Size(w + 4f, h + 4f),
            style = Stroke(2f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(5f, 3f), 0f)),
          )
        }
      }
      for (guide in controller.alignmentGuides) {
        when (guide.axis) {
          CanvasGuideAxis.Vertical -> {
            val p1 = worldToScreen(CanvasPoint(guide.position, guide.start), state.viewport)
            val p2 = worldToScreen(CanvasPoint(guide.position, guide.end), state.viewport)
            drawLine(primary, Offset(p1.x.toFloat(), p1.y.toFloat()), Offset(p2.x.toFloat(), p2.y.toFloat()), 1.5f)
          }
          CanvasGuideAxis.Horizontal -> {
            val p1 = worldToScreen(CanvasPoint(guide.start, guide.position), state.viewport)
            val p2 = worldToScreen(CanvasPoint(guide.end, guide.position), state.viewport)
            drawLine(primary, Offset(p1.x.toFloat(), p1.y.toFloat()), Offset(p2.x.toFloat(), p2.y.toFloat()), 1.5f)
          }
        }
      }
    }
  }
}

// ===========================================================================
// 3. feature-animation-canvas-{fw}: Keyframe interpolation + onion skinning
// ===========================================================================

enum class AnimationEasingPreset(
  val label: String,
  val c1x: Double,
  val c1y: Double,
  val c2x: Double,
  val c2y: Double,
) {
  Linear("Linear", 0.0, 0.0, 1.0, 1.0),
  EaseIn("Ease In", 0.42, 0.0, 1.0, 1.0),
  EaseOut("Ease Out", 0.0, 0.0, 0.58, 1.0),
  EaseInOut("Ease In-Out", 0.42, 0.0, 0.58, 1.0),
}

data class AnimationCubicBezier(
  val c1x: Double,
  val c1y: Double,
  val c2x: Double,
  val c2y: Double,
)

sealed interface AnimationEasing {
  data class Preset(
    val preset: AnimationEasingPreset,
  ) : AnimationEasing

  data class Cubic(
    val bezier: AnimationCubicBezier,
  ) : AnimationEasing
}

data class AnimationShapeEasings(
  val x: AnimationEasing? = null,
  val y: AnimationEasing? = null,
  val rotation: AnimationEasing? = null,
  val scale: AnimationEasing? = null,
  val opacity: AnimationEasing? = null,
)

data class AnimationShapeState(
  val id: String,
  val x: Double,
  val y: Double,
  val rotation: Double = 0.0,
  val scale: Double = 1.0,
  val opacity: Double = 1.0,
  val easings: AnimationShapeEasings? = null,
  val easing: AnimationEasing? = null,
  val color: String = "#3b82f6",
)

data class AnimationKeyframe(
  val time: Double,
  val state: List<AnimationShapeState>,
)

data class AnimationBracket(
  val a: AnimationKeyframe,
  val b: AnimationKeyframe,
  val alpha: Double,
)

fun resolveAnimationEasing(easing: AnimationEasing?): AnimationCubicBezier =
  when (easing) {
    null -> AnimationCubicBezier(0.0, 0.0, 1.0, 1.0)
    is AnimationEasing.Preset ->
      AnimationCubicBezier(easing.preset.c1x, easing.preset.c1y, easing.preset.c2x, easing.preset.c2y)
    is AnimationEasing.Cubic -> easing.bezier
  }

fun sampleAnimationCubicBezier(
  t: Double,
  p1x: Double,
  p1y: Double,
  p2x: Double,
  p2y: Double,
): Double {
  if (t <= 0.0) return 0.0
  if (t >= 1.0) return 1.0
  val cx = 3.0 * p1x
  val bx = 3.0 * (p2x - p1x) - cx
  val ax = 1.0 - cx - bx
  val cy = 3.0 * p1y
  val by = 3.0 * (p2y - p1y) - cy
  val ay = 1.0 - cy - by

  fun bezierX(s: Double): Double = ((ax * s + bx) * s + cx) * s

  fun bezierDx(s: Double): Double = (3.0 * ax * s + 2.0 * bx) * s + cx

  fun bezierY(s: Double): Double = ((ay * s + by) * s + cy) * s

  var s = t
  var iter = 0
  while (iter < 8) {
    val xs = bezierX(s) - t
    if (abs(xs) < 1e-6) return bezierY(s)
    val dx = bezierDx(s)
    if (abs(dx) < 1e-6) break
    s -= xs / dx
    iter++
  }

  var lo = 0.0
  var hi = 1.0
  s = t
  while (lo < hi) {
    val xs = bezierX(s)
    if (abs(xs - t) < 1e-6) return bezierY(s)
    if (t > xs) lo = s else hi = s
    s = (lo + hi) / 2.0
    if (hi - lo < 1e-6) break
  }
  return bezierY(s)
}

fun sampleAnimationEasing(
  easing: AnimationEasing?,
  t: Double,
): Double {
  val b = resolveAnimationEasing(easing)
  return sampleAnimationCubicBezier(t, b.c1x, b.c1y, b.c2x, b.c2y)
}

private fun lerpScalar(
  a: Double,
  b: Double,
  t: Double,
): Double = a + (b - a) * t

fun bracketAnimationKeyframes(
  keyframes: List<AnimationKeyframe>,
  time: Double,
): AnimationBracket {
  require(keyframes.isNotEmpty()) { "keyframes must not be empty" }
  val first = keyframes.first()
  val last = keyframes.last()
  if (time <= first.time) return AnimationBracket(first, first, 0.0)
  if (time >= last.time) return AnimationBracket(last, last, 1.0)
  for (i in 0 until keyframes.lastIndex) {
    val a = keyframes[i]
    val b = keyframes[i + 1]
    if (time >= a.time && time <= b.time) {
      val span = b.time - a.time
      val alpha = if (span == 0.0) 0.0 else (time - a.time) / span
      return AnimationBracket(a, b, alpha)
    }
  }
  return AnimationBracket(last, last, 1.0)
}

fun interpolateAnimationState(
  keyframes: List<AnimationKeyframe>,
  time: Double,
): List<AnimationShapeState> {
  if (keyframes.isEmpty()) return emptyList()
  val bracket = bracketAnimationKeyframes(keyframes, time)
  val a = bracket.a
  val b = bracket.b
  val alpha = bracket.alpha
  val bById = b.state.associateBy { it.id }
  val aIds = mutableSetOf<String>()
  val result = mutableListOf<AnimationShapeState>()

  for (aShape in a.state) {
    aIds.add(aShape.id)
    val bShape = bById[aShape.id]
    if (bShape == null) {
      result.add(aShape.copy(opacity = lerpScalar(aShape.opacity, 0.0, alpha)))
    } else if (a == b) {
      result.add(bShape)
    } else {
      val tx = sampleAnimationEasing(bShape.easings?.x ?: bShape.easing, alpha)
      val ty = sampleAnimationEasing(bShape.easings?.y ?: bShape.easing, alpha)
      val tr = sampleAnimationEasing(bShape.easings?.rotation ?: bShape.easing, alpha)
      val ts = sampleAnimationEasing(bShape.easings?.scale ?: bShape.easing, alpha)
      val to = sampleAnimationEasing(bShape.easings?.opacity ?: bShape.easing, alpha)
      result.add(
        AnimationShapeState(
          id = aShape.id,
          x = lerpScalar(aShape.x, bShape.x, tx),
          y = lerpScalar(aShape.y, bShape.y, ty),
          rotation = lerpScalar(aShape.rotation, bShape.rotation, tr),
          scale = lerpScalar(aShape.scale, bShape.scale, ts),
          opacity = lerpScalar(aShape.opacity, bShape.opacity, to),
          color = bShape.color,
        ),
      )
    }
  }

  for (bShape in b.state) {
    if (bShape.id in aIds) continue
    if (a == b) {
      result.add(bShape)
    } else {
      result.add(bShape.copy(opacity = lerpScalar(0.0, bShape.opacity, alpha)))
    }
  }
  return result
}

class AnimationCanvasController(
  initialKeyframes: List<AnimationKeyframe>,
  initialFps: Double = 24.0,
  initialLoop: Boolean = true,
  initialOnionSkin: Boolean = false,
) {
  var keyframes by mutableStateOf(initialKeyframes.sortedBy { it.time })
    private set
  var currentTime by mutableDoubleStateOf(initialKeyframes.minOfOrNull { it.time } ?: 0.0)
    private set
  private var fpsState by mutableDoubleStateOf(initialFps.coerceIn(1.0, 120.0))
  val fps: Double get() = fpsState
  var playing by mutableStateOf(false)
    private set
  var loop by mutableStateOf(initialLoop)
    private set
  var onionSkin by mutableStateOf(initialOnionSkin)
    private set

  val startTime: Double get() = keyframes.firstOrNull()?.time ?: 0.0
  val endTime: Double get() = keyframes.lastOrNull()?.time ?: 1.0

  fun togglePlay() {
    playing = !playing
  }

  fun toggleLoop() {
    loop = !loop
  }

  fun toggleOnionSkin() {
    onionSkin = !onionSkin
  }

  fun setFps(nextFps: Double) {
    fpsState = nextFps.coerceIn(1.0, 120.0)
  }

  fun seek(time: Double) {
    currentTime = time.coerceIn(startTime, max(startTime, endTime))
  }

  fun stepFrame(deltaFrames: Int) {
    advance(deltaFrames / fps)
  }

  fun advance(deltaSeconds: Double) {
    val minT = startTime
    val maxT = max(minT, endTime)
    val span = maxT - minT
    val next = currentTime + deltaSeconds
    currentTime =
      if (span <= 0.0) {
        minT
      } else if (loop) {
        val offset = ((next - minT) % span + span) % span
        minT + offset
      } else {
        if (next >= maxT) {
          playing = false
          maxT
        } else {
          next.coerceAtLeast(minT)
        }
      }
  }

  fun addOrReplaceKeyframe(keyframe: AnimationKeyframe) {
    keyframes = (keyframes.filterNot { abs(it.time - keyframe.time) < 1e-6 } + keyframe).sortedBy { it.time }
  }

  fun currentShapes(): List<AnimationShapeState> = interpolateAnimationState(keyframes, currentTime)

  fun onionSkinFrames(): List<Pair<Double, List<AnimationShapeState>>> {
    if (!onionSkin || keyframes.isEmpty()) return emptyList()
    val frameStep = 1.0 / fps
    val prevTime = (currentTime - frameStep).coerceAtLeast(startTime)
    val nextTime = (currentTime + frameStep).coerceAtMost(endTime)
    return buildList {
      if (prevTime < currentTime) add(0.28 to interpolateAnimationState(keyframes, prevTime))
      if (nextTime > currentTime) add(0.22 to interpolateAnimationState(keyframes, nextTime))
    }
  }
}

@Composable
fun MoleculeAnimationCanvas(
  controller: AnimationCanvasController,
  modifier: Modifier = Modifier,
  canvasHeight: Dp = 190.dp,
  onSeek: (Double) -> Unit = {},
) {
  val canvasLabel = t("animationCanvas.aria.canvas", "Animation canvas")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val shapes = controller.currentShapes()
  val ghosts = controller.onionSkinFrames()
  val fpsOptions = listOf(12.0, 24.0, 30.0, 60.0)

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = canvasLabel },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Button(onClick = { controller.togglePlay() }) {
        Text(if (controller.playing) "Pause" else "Play")
      }
      FilterChip(
        selected = controller.loop,
        onClick = { controller.toggleLoop() },
        label = { Text("Loop") },
      )
      FilterChip(
        selected = controller.onionSkin,
        onClick = { controller.toggleOnionSkin() },
        label = { Text("Onion Skin") },
      )
      for (rate in fpsOptions) {
        FilterChip(
          selected = abs(controller.fps - rate) < 0.5,
          onClick = { controller.setFps(rate) },
          label = { Text("${rate.roundToInt()} fps") },
        )
      }
    }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .testTag("animation-canvas-stage"),
    ) {
      for ((ghostAlpha, ghostShapes) in ghosts) {
        for (s in ghostShapes) {
          val side = (24.0 * s.scale).toFloat().coerceAtLeast(4f)
          rotate(s.rotation.toFloat(), Offset(s.x.toFloat(), s.y.toFloat())) {
            drawRect(
              color = parseStudioColor(s.color, primary).copy(alpha = (s.opacity * ghostAlpha).toFloat().coerceIn(0f, 1f)),
              topLeft = Offset(s.x.toFloat() - side / 2f, s.y.toFloat() - side / 2f),
              size = Size(side, side),
            )
          }
        }
      }
      for (s in shapes) {
        val side = (24.0 * s.scale).toFloat().coerceAtLeast(4f)
        rotate(s.rotation.toFloat(), Offset(s.x.toFloat(), s.y.toFloat())) {
          drawRect(
            color = parseStudioColor(s.color, primary).copy(alpha = s.opacity.toFloat().coerceIn(0f, 1f)),
            topLeft = Offset(s.x.toFloat() - side / 2f, s.y.toFloat() - side / 2f),
            size = Size(side, side),
          )
        }
      }
    }

    val rangeEnd = max(controller.startTime + 0.01, controller.endTime)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      Text("t=${formatStudioDecimal(controller.currentTime, 2)}s", style = MaterialTheme.typography.labelMedium)
      Slider(
        value = controller.currentTime.toFloat().coerceIn(controller.startTime.toFloat(), rangeEnd.toFloat()),
        onValueChange = {
          controller.seek(it.toDouble())
          onSeek(controller.currentTime)
        },
        valueRange = controller.startTime.toFloat()..rangeEnd.toFloat(),
        modifier = Modifier.weight(1f).testTag("animation-timeline-slider"),
      )
      Text("${controller.keyframes.size} kf", style = MaterialTheme.typography.labelMedium)
    }
  }
}

// ===========================================================================
// 4. feature-image-canvas-{fw}: Pixel/layer filters + MoleculeImageCanvas
// ===========================================================================

data class ImagePanOffset(
  val x: Double = 0.0,
  val y: Double = 0.0,
)

data class ImageCanvasFilters(
  val brightness: Double = 1.0,
  val contrast: Double = 1.0,
  val saturation: Double = 1.0,
  val hue: Double = 0.0,
  val sepia: Double = 0.0,
  val grayscale: Double = 0.0,
  val blur: Double = 0.0,
  val sharpen: Double = 0.0,
)

enum class ImageLayerBlendMode(
  val label: String,
) {
  Normal("Normal"),
  Multiply("Multiply"),
  Screen("Screen"),
  Overlay("Overlay"),
  Darken("Darken"),
  Lighten("Lighten"),
}

enum class ImageCanvasTool(
  val label: String,
) {
  Pan("Pan"),
  Brush("Brush"),
  Eraser("Eraser"),
  Crop("Crop"),
}

data class ImageBrushStroke(
  val id: String,
  val points: List<CanvasPoint>,
  val color: String,
  val radius: Double,
  val isEraser: Boolean = false,
)

data class ImageCropRect(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double,
)

data class ImageEditorLayer(
  val id: String,
  val name: String,
  val visible: Boolean = true,
  val opacity: Double = 1.0,
  val blendMode: ImageLayerBlendMode = ImageLayerBlendMode.Normal,
  val strokes: List<ImageBrushStroke> = emptyList(),
)

private fun fmtFilterNum(value: Double): String {
  val rounded = (value * 1000.0).roundToInt() / 1000.0
  return if (rounded == rounded.roundToInt().toDouble()) rounded.roundToInt().toString() else rounded.toString()
}

fun composeImageFilterString(filters: ImageCanvasFilters?): String {
  if (filters == null) return "none"
  val parts = mutableListOf<String>()
  if (filters.brightness.isFinite()) {
    val v = max(0.0, filters.brightness)
    if (v != 1.0) parts.add("brightness(${fmtFilterNum(v)})")
  }
  if (filters.contrast.isFinite()) {
    val v = max(0.0, filters.contrast)
    if (v != 1.0) parts.add("contrast(${fmtFilterNum(v)})")
  }
  if (filters.saturation.isFinite()) {
    val v = max(0.0, filters.saturation)
    if (v != 1.0) parts.add("saturate(${fmtFilterNum(v)})")
  }
  if (filters.hue.isFinite()) {
    val v = ((filters.hue % 360.0) + 360.0) % 360.0
    if (v != 0.0) parts.add("hue-rotate(${fmtFilterNum(v)}deg)")
  }
  if (filters.sepia.isFinite()) {
    val v = filters.sepia.coerceIn(0.0, 1.0)
    if (v > 0.0) parts.add("sepia(${fmtFilterNum(v)})")
  }
  if (filters.grayscale.isFinite()) {
    val v = filters.grayscale.coerceIn(0.0, 1.0)
    if (v > 0.0) parts.add("grayscale(${fmtFilterNum(v)})")
  }
  if (filters.blur.isFinite()) {
    val v = max(0.0, filters.blur)
    if (v > 0.0) parts.add("blur(${fmtFilterNum(v)}px)")
  }
  if (filters.sharpen.isFinite()) {
    val v = filters.sharpen.coerceIn(0.0, 1.0)
    if (v > 0.0) parts.add("contrast(${fmtFilterNum(1.0 + 0.5 * v)})")
  }
  return if (parts.isEmpty()) "none" else parts.joinToString(" ")
}

fun imageScreenToCanvas(
  point: CanvasPoint,
  canvasSize: CanvasSize,
  imageSize: CanvasSize,
  zoom: Double,
  pan: ImagePanOffset,
): CanvasPoint {
  val safeZoom = if (zoom.isFinite() && zoom > 0.0) zoom else 1.0
  val dx = point.x - canvasSize.width / 2.0 - pan.x
  val dy = point.y - canvasSize.height / 2.0 - pan.y
  return CanvasPoint(
    x = dx / safeZoom + imageSize.width / 2.0,
    y = dy / safeZoom + imageSize.height / 2.0,
  )
}

fun clampImagePan(
  pan: ImagePanOffset,
  canvasSize: CanvasSize,
  imageSize: CanvasSize,
  zoom: Double,
): ImagePanOffset {
  val safeZoom = if (zoom.isFinite() && zoom > 0.0) zoom else 1.0
  val maxX = canvasSize.width / 2.0 + (imageSize.width * safeZoom) / 4.0
  val maxY = canvasSize.height / 2.0 + (imageSize.height * safeZoom) / 4.0
  val px = if (pan.x.isFinite()) pan.x.coerceIn(-maxX, maxX) else 0.0
  val py = if (pan.y.isFinite()) pan.y.coerceIn(-maxY, maxY) else 0.0
  return ImagePanOffset(px, py)
}

class ImageCanvasController(
  val imageSize: CanvasSize = CanvasSize(512.0, 512.0),
  initialFilters: ImageCanvasFilters = ImageCanvasFilters(),
  initialLayers: List<ImageEditorLayer> = listOf(ImageEditorLayer(id = "layer-1", name = "Base Layer")),
) {
  var filters by mutableStateOf(initialFilters)
    private set
  var layers by mutableStateOf(initialLayers)
    private set
  var activeLayerId by mutableStateOf(initialLayers.firstOrNull()?.id)
    private set
  var activeTool by mutableStateOf(ImageCanvasTool.Pan)
    private set
  var zoom by mutableDoubleStateOf(1.0)
    private set
  var pan by mutableStateOf(ImagePanOffset())
    private set
  var cropRect by mutableStateOf<ImageCropRect?>(null)
    private set

  fun selectTool(tool: ImageCanvasTool) {
    activeTool = tool
  }

  fun updateFilters(transform: (ImageCanvasFilters) -> ImageCanvasFilters) {
    filters = transform(filters)
  }

  fun resetFilters() {
    filters = ImageCanvasFilters()
  }

  fun setLayerOpacity(
    layerId: String,
    opacity: Double,
  ) {
    layers = layers.map { if (it.id == layerId) it.copy(opacity = opacity.coerceIn(0.0, 1.0)) else it }
  }

  fun setLayerBlendMode(
    layerId: String,
    mode: ImageLayerBlendMode,
  ) {
    layers = layers.map { if (it.id == layerId) it.copy(blendMode = mode) else it }
  }

  fun addStrokeToActiveLayer(stroke: ImageBrushStroke) {
    val targetId = activeLayerId ?: return
    layers = layers.map { if (it.id == targetId) it.copy(strokes = it.strokes + stroke) else it }
  }

  fun setCrop(rect: ImageCropRect?) {
    cropRect = rect
  }

  fun zoomBy(factor: Double) {
    if (!factor.isFinite() || factor <= 0.0) return
    zoom = (zoom * factor).coerceIn(0.05, 32.0)
  }

  fun panBy(
    dx: Double,
    dy: Double,
    canvasSize: CanvasSize = CanvasSize(512.0, 512.0),
  ) {
    pan = clampImagePan(ImagePanOffset(pan.x + dx, pan.y + dy), canvasSize, imageSize, zoom)
  }

  fun activeLayer(): ImageEditorLayer? = layers.firstOrNull { it.id == activeLayerId }
}

@Composable
fun MoleculeImageCanvas(
  controller: ImageCanvasController,
  modifier: Modifier = Modifier,
  canvasHeight: Dp = 180.dp,
) {
  val regionLabel = t("imageCanvas.aria.region", "Image canvas")
  val outline = MaterialTheme.colorScheme.outlineVariant
  val primary = MaterialTheme.colorScheme.primary
  val activeLayer = controller.activeLayer()
  val filterCss = composeImageFilterString(controller.filters)

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = regionLabel },
    verticalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (tool in ImageCanvasTool.entries) {
        FilterChip(
          selected = controller.activeTool == tool,
          onClick = { controller.selectTool(tool) },
          label = { Text(tool.label) },
        )
      }
      OutlinedButton(onClick = { controller.resetFilters() }) { Text("Reset Filters") }
    }

    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      Text("Brightness", style = MaterialTheme.typography.labelMedium)
      Slider(
        value =
          controller.filters.brightness
            .toFloat()
            .coerceIn(0f, 2f),
        onValueChange = { v -> controller.updateFilters { it.copy(brightness = v.toDouble()) } },
        valueRange = 0f..2f,
        modifier = Modifier.weight(1f).testTag("image-brightness-slider"),
      )
      Text("Blur", style = MaterialTheme.typography.labelMedium)
      Slider(
        value =
          controller.filters.blur
            .toFloat()
            .coerceIn(0f, 20f),
        onValueChange = { v -> controller.updateFilters { it.copy(blur = v.toDouble()) } },
        valueRange = 0f..20f,
        modifier = Modifier.weight(1f).testTag("image-blur-slider"),
      )
    }

    if (activeLayer != null) {
      FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text("Blend:", style = MaterialTheme.typography.labelMedium)
        for (mode in ImageLayerBlendMode.entries) {
          FilterChip(
            selected = activeLayer.blendMode == mode,
            onClick = { controller.setLayerBlendMode(activeLayer.id, mode) },
            label = { Text(mode.label) },
          )
        }
      }
    }

    Text("Filter: $filterCss", style = MaterialTheme.typography.labelSmall)

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .testTag("image-canvas-viewport"),
    ) {
      val bFactor =
        controller.filters.brightness
          .toFloat()
          .coerceIn(0f, 2f)
      val baseShade = (0.5f * bFactor).coerceIn(0.05f, 1f)
      val layerOpacity = (activeLayer?.opacity ?: 1.0).toFloat().coerceIn(0f, 1f)
      drawRect(Color(baseShade * 0.7f, baseShade * 0.8f, baseShade, layerOpacity))
      for (layer in controller.layers.filter { it.visible }) {
        val alpha = layer.opacity.toFloat().coerceIn(0f, 1f)
        for (stroke in layer.strokes) {
          val pts = stroke.points.map { Offset(it.x.toFloat(), it.y.toFloat()) }
          val strokeCol =
            if (stroke.isEraser) {
              Color.White.copy(alpha = 0.5f)
            } else {
              parseStudioColor(stroke.color, primary).copy(alpha = alpha)
            }
          drawSmoothPolyline(pts, strokeCol, max(1f, stroke.radius.toFloat() * 2f))
        }
      }
      controller.cropRect?.let { crop ->
        drawRect(
          color = primary,
          topLeft = Offset(crop.x.toFloat(), crop.y.toFloat()),
          size = Size(crop.width.toFloat(), crop.height.toFloat()),
          style = Stroke(2f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 4f), 0f)),
        )
      }
    }
  }
}

// ===========================================================================
// 5. flow-canvas-{fw}: DAG node/port/edge graph + MoleculeFlowCanvas
// ===========================================================================

class FlowCanvasController(
  initialNodes: List<FlowNodeData> = emptyList(),
  initialEdges: List<FlowEdgeData> = emptyList(),
  val allowCycles: Boolean = false,
) {
  var graph by mutableStateOf(FlowGraphState(initialNodes, initialEdges))
    private set
  var showMinimap by mutableStateOf(true)
    private set
  var lastValidationError by mutableStateOf<String?>(null)
    private set

  private var edgeCounter = initialEdges.size

  fun addNode(node: FlowNodeData) {
    graph = graph.copy(nodes = graph.nodes + node)
  }

  fun selectNode(id: String?) {
    graph = graph.copy(selectedNodeIds = if (id == null) emptySet() else setOf(id), selectedEdgeIds = emptySet())
  }

  fun selectEdge(id: String?) {
    graph = graph.copy(selectedEdgeIds = if (id == null) emptySet() else setOf(id), selectedNodeIds = emptySet())
  }

  fun moveNode(
    id: String,
    position: CanvasPoint,
  ) {
    graph = graph.copy(nodes = flowMoveNode(graph.nodes, id, position))
  }

  fun connect(
    source: String,
    target: String,
    sourceHandle: String? = null,
    targetHandle: String? = null,
    label: String? = null,
  ): Boolean {
    edgeCounter++
    val candidate = FlowEdgeData("edge-$edgeCounter", source, target, sourceHandle, targetHandle, label)
    val error = flowValidateConnection(graph.nodes, graph.edges, candidate, allowCycles)
    lastValidationError = error
    if (error != null) return false
    graph = graph.copy(edges = graph.edges + candidate)
    return true
  }

  fun deleteSelection() {
    var nodes = graph.nodes
    var edges = graph.edges.filterNot { it.id in graph.selectedEdgeIds }
    for (nodeId in graph.selectedNodeIds) {
      val (nextNodes, nextEdges) = flowRemoveNode(nodes, edges, nodeId)
      nodes = nextNodes
      edges = nextEdges
    }
    graph = graph.copy(nodes = nodes, edges = edges, selectedNodeIds = emptySet(), selectedEdgeIds = emptySet())
  }

  fun autoLayout() {
    graph = graph.copy(nodes = flowAutoLayoutDag(graph.nodes, graph.edges))
  }

  fun toggleMinimap() {
    showMinimap = !showMinimap
  }

  fun panBy(
    dx: Double,
    dy: Double,
  ) {
    graph = graph.copy(viewport = graph.viewport.copy(x = graph.viewport.x + dx, y = graph.viewport.y + dy))
  }

  fun zoom(sample: CanvasZoomSample) {
    graph = graph.copy(viewport = zoomFlowViewport(graph.viewport, sample))
  }
}

@Composable
fun MoleculeFlowCanvas(
  controller: FlowCanvasController,
  modifier: Modifier = Modifier,
  showGrid: Boolean = true,
  canvasHeight: Dp = 200.dp,
  onGraphChange: (FlowGraphState) -> Unit = {},
) {
  val label = t("flowCanvas.aria.canvas", "Flow canvas")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val surfaceVariant = MaterialTheme.colorScheme.surfaceVariant
  val errorColor = MaterialTheme.colorScheme.error
  val state = controller.graph

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      OutlinedButton(onClick = {
        controller.autoLayout()
        onGraphChange(controller.graph)
      }) { Text("Auto Layout") }
      FilterChip(
        selected = controller.showMinimap,
        onClick = { controller.toggleMinimap() },
        label = { Text("Minimap") },
      )
      OutlinedButton(
        onClick = {
          controller.deleteSelection()
          onGraphChange(controller.graph)
        },
        enabled = state.selectedNodeIds.isNotEmpty() || state.selectedEdgeIds.isNotEmpty(),
      ) { Text("Delete Selected") }
      Text("Nodes: ${state.nodes.size} · Edges: ${state.edges.size}", style = MaterialTheme.typography.labelMedium)
    }

    controller.lastValidationError?.let { err ->
      Text(err, color = errorColor, style = MaterialTheme.typography.labelMedium)
    }

    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      for (node in state.nodes) {
        FilterChip(
          selected = node.id in state.selectedNodeIds,
          onClick = { controller.selectNode(node.id) },
          label = { Text(node.label) },
        )
      }
    }

    Box(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp)),
    ) {
      Canvas(modifier = Modifier.fillMaxWidth().height(canvasHeight).testTag("flow-canvas-stage")) {
        if (showGrid) {
          val step = (24.0 * state.viewport.zoom).toFloat().coerceIn(8f, 64f)
          var gx = 0f
          while (gx <= size.width) {
            var gy = 0f
            while (gy <= size.height) {
              drawCircle(outline.copy(alpha = 0.45f), 1.5f, Offset(gx, gy))
              gy += step
            }
            gx += step
          }
        }
        val byId = state.nodes.associateBy { it.id }
        val scale =
          state.viewport.zoom
            .toFloat()
            .coerceIn(0.2f, 4f)
        val ox = state.viewport.x.toFloat()
        val oy = state.viewport.y.toFloat()

        for (edge in state.edges) {
          val src = byId[edge.source] ?: continue
          val dst = byId[edge.target] ?: continue
          val p1 = flowDefaultSourcePort(src)
          val p2 = flowDefaultTargetPort(dst)
          val curve = flowCurve(p1, p2)
          val seg = curve.segments.firstOrNull() as? CanvasPathSegment.CubicTo ?: continue
          val path =
            Path().apply {
              moveTo((p1.x.toFloat() * scale) + ox, (p1.y.toFloat() * scale) + oy)
              cubicTo(
                (seg.control1.x.toFloat() * scale) + ox,
                (seg.control1.y.toFloat() * scale) + oy,
                (seg.control2.x.toFloat() * scale) + ox,
                (seg.control2.y.toFloat() * scale) + oy,
                (seg.to.x.toFloat() * scale) + ox,
                (seg.to.y.toFloat() * scale) + oy,
              )
            }
          val edgeColor = if (edge.id in state.selectedEdgeIds) primary else outline
          drawPath(path, edgeColor, style = Stroke(2.5f, cap = StrokeCap.Round))
        }

        for (node in state.nodes) {
          val nx = node.position.x.toFloat() * scale + ox
          val ny = node.position.y.toFloat() * scale + oy
          val nw = node.width.toFloat() * scale
          val nh = node.height.toFloat() * scale
          val selected = node.id in state.selectedNodeIds
          drawRoundRect(
            color = surfaceVariant,
            topLeft = Offset(nx, ny),
            size = Size(nw, nh),
            cornerRadius = CornerRadius(8f, 8f),
          )
          drawRoundRect(
            color = if (selected) primary else outline,
            topLeft = Offset(nx, ny),
            size = Size(nw, nh),
            cornerRadius = CornerRadius(8f, 8f),
            style = Stroke(if (selected) 2.5f else 1.5f),
          )
          drawCircle(primary, (FLOW_PORT_RADIUS * scale).toFloat(), Offset(nx, ny + nh / 2f))
          drawCircle(primary, (FLOW_PORT_RADIUS * scale).toFloat(), Offset(nx + nw, ny + nh / 2f))
        }

        if (controller.showMinimap && state.nodes.isNotEmpty()) {
          val mapW = 92f
          val mapH = 56f
          val mx = size.width - mapW - 8f
          val my = size.height - mapH - 8f
          drawRoundRect(
            color = surfaceVariant.copy(alpha = 0.85f),
            topLeft = Offset(mx, my),
            size = Size(mapW, mapH),
            cornerRadius = CornerRadius(4f, 4f),
          )
          drawRoundRect(
            color = outline,
            topLeft = Offset(mx, my),
            size = Size(mapW, mapH),
            cornerRadius = CornerRadius(4f, 4f),
            style = Stroke(1f),
          )
          val minX = state.nodes.minOf { it.position.x }
          val maxX = state.nodes.maxOf { it.position.x + it.width }
          val minY = state.nodes.minOf { it.position.y }
          val maxY = state.nodes.maxOf { it.position.y + it.height }
          val spanX = max(1.0, maxX - minX)
          val spanY = max(1.0, maxY - minY)
          for (node in state.nodes) {
            val rx = mx + 6f + (((node.position.x - minX) / spanX) * (mapW - 18f)).toFloat()
            val ry = my + 6f + (((node.position.y - minY) / spanY) * (mapH - 16f)).toFloat()
            drawRect(primary, Offset(rx, ry), Size(8f, 5f))
          }
        }
      }
    }
  }
}

// ===========================================================================
// 6. mind-map-canvas-{fw}: Radial / tree hierarchy + MoleculeMindMapCanvas
// ===========================================================================

class MindMapCanvasController(
  initialRoot: MindMapNodeData,
  initialLayout: MindMapLayoutMode = MindMapLayoutMode.Radial,
) {
  var root by mutableStateOf(initialRoot)
    private set
  var layoutMode by mutableStateOf(initialLayout)
    private set
  var selectedNodeId by mutableStateOf(initialRoot.id)
    private set

  private var childCounter = 0

  fun selectNode(id: String) {
    if (mindMapFindNode(root, id) != null) selectedNodeId = id
  }

  fun setLayout(mode: MindMapLayoutMode) {
    layoutMode = mode
  }

  fun addChildToSelected(text: String = "New idea"): MindMapNodeData {
    childCounter++
    val child = MindMapNodeData(id = "mm-node-$childCounter", text = text)
    root = mindMapAddChild(root, selectedNodeId, child)
    return child
  }

  fun addSiblingToSelected(text: String = "Sibling idea"): MindMapNodeData? {
    if (selectedNodeId == root.id) return null
    childCounter++
    val sibling = MindMapNodeData(id = "mm-node-$childCounter", text = text)
    root = mindMapAddSibling(root, selectedNodeId, sibling)
    return sibling
  }

  fun toggleCollapseSelected() {
    root = mindMapToggleCollapsed(root, selectedNodeId)
  }

  fun renameSelected(text: String) {
    root = mindMapSetText(root, selectedNodeId, text)
  }

  fun removeSelected(): Boolean {
    if (selectedNodeId == root.id) return false
    val next = mindMapRemoveNode(root, selectedNodeId)
    if (next === root) return false
    root = next
    selectedNodeId = root.id
    return true
  }

  fun reparent(
    nodeId: String,
    newParentId: String,
  ): Boolean {
    val next = mindMapReparentNode(root, nodeId, newParentId)
    if (next === root) return false
    root = next
    return true
  }

  fun computeLayout(origin: CanvasPoint = CanvasPoint(260.0, 100.0)): MindMapLayoutResult =
    when (layoutMode) {
      MindMapLayoutMode.Radial -> computeMindMapRadialLayout(root, origin = origin, ringSpacing = 95.0, nodeWidth = 90.0, nodeHeight = 32.0)
      MindMapLayoutMode.Horizontal ->
        computeMindMapTreeLayout(
          root,
          vertical = false,
          origin = CanvasPoint(70.0, origin.y),
          stepX = 120.0,
          stepY = 44.0,
          nodeWidth = 90.0,
          nodeHeight = 32.0,
        )
      MindMapLayoutMode.Vertical ->
        computeMindMapTreeLayout(
          root,
          vertical = true,
          origin = CanvasPoint(origin.x, 36.0),
          stepX = 64.0,
          stepY = 104.0,
          nodeWidth = 90.0,
          nodeHeight = 32.0,
        )
    }
}

@Composable
fun MoleculeMindMapCanvas(
  controller: MindMapCanvasController,
  modifier: Modifier = Modifier,
  canvasHeight: Dp = 190.dp,
  onRootChange: (MindMapNodeData) -> Unit = {},
) {
  val label = t("mindMap.aria.canvas", "Mind map canvas")
  val newIdeaText = t("mindMap.defaults.newChild", "New idea")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val surfaceVariant = MaterialTheme.colorScheme.surfaceVariant
  val layout = controller.computeLayout()
  val selectedNode = mindMapFindNode(controller.root, controller.selectedNodeId)

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (mode in MindMapLayoutMode.entries) {
        FilterChip(
          selected = controller.layoutMode == mode,
          onClick = { controller.setLayout(mode) },
          label = { Text(mode.name) },
        )
      }
      OutlinedButton(onClick = {
        controller.addChildToSelected(newIdeaText)
        onRootChange(controller.root)
      }) { Text("Add Child") }
      OutlinedButton(
        onClick = {
          controller.addSiblingToSelected("Sibling")
          onRootChange(controller.root)
        },
        enabled = controller.selectedNodeId != controller.root.id,
      ) { Text("Add Sibling") }
      OutlinedButton(
        onClick = {
          controller.toggleCollapseSelected()
          onRootChange(controller.root)
        },
        enabled = selectedNode != null && selectedNode.children.isNotEmpty(),
      ) {
        Text(if (selectedNode?.collapsed == true) "Expand" else "Collapse")
      }
    }

    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      for (node in layout.visibleNodes) {
        FilterChip(
          selected = node.id == controller.selectedNodeId,
          onClick = { controller.selectNode(node.id) },
          label = { Text(node.text) },
        )
      }
    }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .testTag("mind-map-canvas-stage"),
    ) {
      val nw = 90f
      val nh = 32f
      for (edge in layout.edges) {
        val p = layout.positions[edge.parentId] ?: continue
        val c = layout.positions[edge.childId] ?: continue
        val start = CanvasPoint(p.x + nw / 2.0, p.y + nh / 2.0)
        val end = CanvasPoint(c.x + nw / 2.0, c.y + nh / 2.0)
        val curve = horizontalBezierPath(start, end, 20.0)
        val seg = curve.segments.firstOrNull() as? CanvasPathSegment.CubicTo ?: continue
        val path =
          Path().apply {
            moveTo(start.x.toFloat(), start.y.toFloat())
            cubicTo(
              seg.control1.x.toFloat(),
              seg.control1.y.toFloat(),
              seg.control2.x.toFloat(),
              seg.control2.y.toFloat(),
              seg.to.x.toFloat(),
              seg.to.y.toFloat(),
            )
          }
        drawPath(path, outline, style = Stroke(2f))
      }
      for (node in layout.visibleNodes) {
        val pos = layout.positions[node.id] ?: continue
        val isSelected = node.id == controller.selectedNodeId
        val accent = parseStudioColor(node.color, primary)
        drawRoundRect(
          color = surfaceVariant,
          topLeft = Offset(pos.x.toFloat(), pos.y.toFloat()),
          size = Size(nw, nh),
          cornerRadius = CornerRadius(6f, 6f),
        )
        drawRect(accent, Offset(pos.x.toFloat(), pos.y.toFloat()), Size(4f, nh))
        drawRoundRect(
          color = if (isSelected) primary else outline,
          topLeft = Offset(pos.x.toFloat(), pos.y.toFloat()),
          size = Size(nw, nh),
          cornerRadius = CornerRadius(6f, 6f),
          style = Stroke(if (isSelected) 2.5f else 1f),
        )
      }
    }
  }
}

// ===========================================================================
// 7. whiteboard-canvas-{fw}: Freehand, stickies, connectors, laser, cursors
// ===========================================================================

class WhiteboardCanvasController(
  initialStrokes: List<WhiteboardStrokeData> = emptyList(),
  initialShapes: List<WhiteboardShapeData> = emptyList(),
  initialStickyNotes: List<WhiteboardStickyNoteData> = emptyList(),
  initialConnectors: List<WhiteboardConnectorData> = emptyList(),
  initialCollaborators: List<WhiteboardCollaboratorCursor> = emptyList(),
) {
  var tool by mutableStateOf(WhiteboardTool.Pen)
    private set
  var strokeColor by mutableStateOf("#1f2937")
  var strokeWidth by mutableDoubleStateOf(2.0)
  var strokes by mutableStateOf(initialStrokes)
    private set
  var shapes by mutableStateOf(initialShapes)
    private set
  var stickyNotes by mutableStateOf(initialStickyNotes)
    private set
  var connectors by mutableStateOf(initialConnectors)
    private set
  var laserTrail by mutableStateOf<List<CanvasPoint>>(emptyList())
    private set
  var collaborators by mutableStateOf(initialCollaborators)
    private set

  private var idCounter = 0

  fun selectTool(next: WhiteboardTool) {
    tool = next
  }

  fun addStroke(
    kind: WhiteboardStrokeKind,
    points: List<CanvasPoint>,
    color: String = if (kind == WhiteboardStrokeKind.Pen) strokeColor else whiteboardDefaultStrokeColor(kind),
    width: Double = if (kind == WhiteboardStrokeKind.Pen) strokeWidth else whiteboardDefaultStrokeWidth(kind),
  ) {
    if (points.isEmpty()) return
    idCounter++
    val next = WhiteboardStrokeData("wb-stroke-$idCounter", kind, points, color, width)
    strokes =
      if (kind == WhiteboardStrokeKind.Eraser) {
        whiteboardApplyEraserStrokes(strokes + next)
      } else {
        strokes + next
      }
  }

  fun addShape(
    kind: WhiteboardShapeKind,
    from: CanvasPoint,
    to: CanvasPoint,
  ): WhiteboardShapeData? {
    val b = canvasBoundsFromPoints(from, to)
    if (b.width < 1.0 && b.height < 1.0) return null
    idCounter++
    val shape = WhiteboardShapeData("wb-shape-$idCounter", kind, from, to, strokeColor, strokeWidth)
    shapes = shapes + shape
    return shape
  }

  fun addStickyNote(
    position: CanvasPoint,
    text: String = "New note",
    background: String = "#fef08a",
  ): WhiteboardStickyNoteData {
    idCounter++
    val note = WhiteboardStickyNoteData("wb-sticky-$idCounter", position, text = text, background = background)
    stickyNotes = stickyNotes + note
    return note
  }

  fun addConnector(
    fromId: String,
    toId: String,
    label: String? = null,
  ): WhiteboardConnectorData {
    idCounter++
    val conn = WhiteboardConnectorData("wb-conn-$idCounter", fromId, toId, label = label)
    connectors = connectors + conn
    return conn
  }

  fun pushLaserPoint(point: CanvasPoint) {
    laserTrail = (laserTrail + point).takeLast(24)
  }

  fun updateCollaborator(cursor: WhiteboardCollaboratorCursor) {
    collaborators = collaborators.filterNot { it.userId == cursor.userId } + cursor
  }

  fun clearBoard() {
    strokes = emptyList()
    shapes = emptyList()
    stickyNotes = emptyList()
    connectors = emptyList()
    laserTrail = emptyList()
  }
}

@Composable
fun MoleculeWhiteboardCanvas(
  controller: WhiteboardCanvasController,
  modifier: Modifier = Modifier,
  readOnly: Boolean = false,
  canvasHeight: Dp = 190.dp,
) {
  val label = t("whiteboard.aria.canvas", "Whiteboard canvas")
  val stickyPlaceholder = t("whiteboard.stickyNote.placeholder", "New note")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val onSurface = MaterialTheme.colorScheme.onSurface
  val errorColor = MaterialTheme.colorScheme.error
  val visibleTools =
    listOf(
      WhiteboardTool.Select,
      WhiteboardTool.Pen,
      WhiteboardTool.Marker,
      WhiteboardTool.Eraser,
      WhiteboardTool.Rect,
      WhiteboardTool.Arrow,
      WhiteboardTool.Sticky,
      WhiteboardTool.Connector,
      WhiteboardTool.Laser,
    )

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (tool in visibleTools) {
        FilterChip(
          selected = controller.tool == tool,
          onClick = { if (!readOnly) controller.selectTool(tool) },
          enabled = !readOnly,
          label = { Text(tool.name) },
        )
      }
      OutlinedButton(
        onClick = {
          controller.addStickyNote(
            CanvasPoint(24.0 + controller.stickyNotes.size * 20.0, 24.0),
            stickyPlaceholder,
          )
        },
        enabled = !readOnly,
      ) { Text("Add Sticky") }
      OutlinedButton(
        onClick = { controller.clearBoard() },
        enabled = !readOnly,
      ) { Text("Clear") }
    }

    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
      Text("Stickies: ${controller.stickyNotes.size}", style = MaterialTheme.typography.labelMedium)
      Text("Strokes: ${controller.strokes.size}", style = MaterialTheme.typography.labelMedium)
      if (controller.collaborators.isNotEmpty()) {
        Text(
          "Collaborators: ${controller.collaborators.joinToString { it.name }}",
          style = MaterialTheme.typography.labelMedium,
        )
      }
    }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .testTag("whiteboard-canvas-stage"),
    ) {
      for (stroke in controller.strokes) {
        val pts = stroke.points.map { Offset(it.x.toFloat(), it.y.toFloat()) }
        drawSmoothPolyline(pts, parseStudioColor(stroke.color, onSurface), stroke.width.toFloat())
      }
      for (shape in controller.shapes) {
        val color = parseStudioColor(shape.stroke, onSurface)
        val sw = shape.strokeWidth.toFloat()
        val b = whiteboardShapeBounds(shape)
        when (shape.kind) {
          WhiteboardShapeKind.Line ->
            drawLine(color, Offset(shape.from.x.toFloat(), shape.from.y.toFloat()), Offset(shape.to.x.toFloat(), shape.to.y.toFloat()), sw)
          WhiteboardShapeKind.Arrow -> {
            val from = Offset(shape.from.x.toFloat(), shape.from.y.toFloat())
            val to = Offset(shape.to.x.toFloat(), shape.to.y.toFloat())
            drawLine(color, from, to, sw)
            val dx = shape.to.x - shape.from.x
            val dy = shape.to.y - shape.from.y
            val len = max(1e-6, sqrt(dx * dx + dy * dy))
            val ux = dx / len
            val uy = dy / len
            val cosA = cos(PI / 7.0)
            val sinA = sin(PI / 7.0)
            val lx = (shape.to.x - 12.0 * (ux * cosA - uy * sinA)).toFloat()
            val ly = (shape.to.y - 12.0 * (uy * cosA + ux * sinA)).toFloat()
            val rx = (shape.to.x - 12.0 * (ux * cosA + uy * sinA)).toFloat()
            val ry = (shape.to.y - 12.0 * (uy * cosA - ux * sinA)).toFloat()
            drawLine(color, Offset(lx, ly), to, sw)
            drawLine(color, Offset(rx, ry), to, sw)
          }
          WhiteboardShapeKind.Rect ->
            drawRect(color, Offset(b.x.toFloat(), b.y.toFloat()), Size(b.width.toFloat(), b.height.toFloat()), style = Stroke(sw))
          WhiteboardShapeKind.Ellipse ->
            drawOval(color, Offset(b.x.toFloat(), b.y.toFloat()), Size(b.width.toFloat(), b.height.toFloat()), style = Stroke(sw))
        }
      }
      val stickyById = controller.stickyNotes.associateBy { it.id }
      for (conn in controller.connectors) {
        val a = stickyById[conn.fromId] ?: continue
        val b = stickyById[conn.toId] ?: continue
        drawLine(
          parseStudioColor(conn.color, primary),
          Offset((a.position.x + a.width / 2.0).toFloat(), (a.position.y + a.height / 2.0).toFloat()),
          Offset((b.position.x + b.width / 2.0).toFloat(), (b.position.y + b.height / 2.0).toFloat()),
          2f,
        )
      }
      for (note in controller.stickyNotes) {
        drawRoundRect(
          color = parseStudioColor(note.background, Color(0xFFFEF08A)),
          topLeft = Offset(note.position.x.toFloat(), note.position.y.toFloat()),
          size = Size(note.width.toFloat(), note.height.toFloat()),
          cornerRadius = CornerRadius(6f, 6f),
        )
      }
      if (controller.laserTrail.size >= 2) {
        drawSmoothPolyline(
          controller.laserTrail.map { Offset(it.x.toFloat(), it.y.toFloat()) },
          errorColor.copy(alpha = 0.85f),
          3.5f,
        )
      }
      for (cursor in controller.collaborators) {
        drawCircle(
          parseStudioColor(cursor.color, primary),
          5f,
          Offset(cursor.position.x.toFloat(), cursor.position.y.toFloat()),
        )
      }
    }
  }
}

// ===========================================================================
// 8. three-viewer-{fw}: 3D projection camera & mesh viewer
// ===========================================================================

enum class ThreeViewerFormat(
  val ext: String,
) {
  Gltf("gltf"),
  Glb("glb"),
  Obj("obj"),
  Stl("stl"),
}

enum class ThreeViewerLighting(
  val label: String,
) {
  Studio("Studio"),
  Sunset("Sunset"),
  Flat("Flat"),
}

data class ThreeMesh3D(
  val id: String,
  val name: String,
  val vertices: List<Vector3D>,
  val edges: List<Pair<Int, Int>>,
  val faces: List<Triple<Int, Int, Int>> = emptyList(),
  val color: String = "#3b82f6",
)

data class ThreeCamera3D(
  val yaw: Double = 0.72,
  val pitch: Double = 0.45,
  val distance: Double = 5.0,
  val target: Vector3D = Vector3D(0.0, 0.0, 0.0),
  val fovDegrees: Double = 45.0,
)

data class ThreeBoundingBox3D(
  val min: Vector3D,
  val max: Vector3D,
) {
  val center: Vector3D
    get() = Vector3D((min.x + max.x) / 2.0, (min.y + max.y) / 2.0, (min.z + max.z) / 2.0)

  val maxDimension: Double
    get() = max(max(max.x - min.x, max.y - min.y), max.z - min.z)
}

data class ProjectedPoint2D(
  val x: Double,
  val y: Double,
  val depth: Double,
  val visible: Boolean,
)

fun resolveThreeViewerFormat(
  src: String,
  explicit: ThreeViewerFormat? = null,
): ThreeViewerFormat {
  if (explicit != null) return explicit
  val clean = src.lowercase().substringBefore('?').substringBefore('#')
  return when {
    clean.endsWith(".glb") -> ThreeViewerFormat.Glb
    clean.endsWith(".obj") -> ThreeViewerFormat.Obj
    clean.endsWith(".stl") -> ThreeViewerFormat.Stl
    else -> ThreeViewerFormat.Gltf
  }
}

fun defaultUnitCubeMesh(
  id: String = "cube-1",
  name: String = "Cube",
): ThreeMesh3D {
  val v =
    listOf(
      Vector3D(-1.0, -1.0, -1.0),
      Vector3D(1.0, -1.0, -1.0),
      Vector3D(1.0, 1.0, -1.0),
      Vector3D(-1.0, 1.0, -1.0),
      Vector3D(-1.0, -1.0, 1.0),
      Vector3D(1.0, -1.0, 1.0),
      Vector3D(1.0, 1.0, 1.0),
      Vector3D(-1.0, 1.0, 1.0),
    )
  val e =
    listOf(
      0 to 1,
      1 to 2,
      2 to 3,
      3 to 0,
      4 to 5,
      5 to 6,
      6 to 7,
      7 to 4,
      0 to 4,
      1 to 5,
      2 to 6,
      3 to 7,
    )
  val f =
    listOf(
      Triple(0, 1, 2),
      Triple(0, 2, 3),
      Triple(4, 5, 6),
      Triple(4, 6, 7),
      Triple(0, 1, 5),
      Triple(0, 5, 4),
      Triple(2, 3, 7),
      Triple(2, 7, 6),
    )
  return ThreeMesh3D(id = id, name = name, vertices = v, edges = e, faces = f)
}

fun defaultPyramidMesh(
  id: String = "pyramid-1",
  name: String = "Pyramid",
): ThreeMesh3D {
  val v =
    listOf(
      Vector3D(2.0, -1.0, -1.0),
      Vector3D(3.6, -1.0, -1.0),
      Vector3D(3.6, -1.0, 0.6),
      Vector3D(2.0, -1.0, 0.6),
      Vector3D(2.8, 0.9, -0.2),
    )
  val e = listOf(0 to 1, 1 to 2, 2 to 3, 3 to 0, 0 to 4, 1 to 4, 2 to 4, 3 to 4)
  val f = listOf(Triple(0, 1, 4), Triple(1, 2, 4), Triple(2, 3, 4), Triple(3, 0, 4))
  return ThreeMesh3D(id = id, name = name, vertices = v, edges = e, faces = f, color = "#10b981")
}

fun computeThreeBoundingBox(meshes: List<ThreeMesh3D>): ThreeBoundingBox3D {
  val allVerts = meshes.flatMap { it.vertices }
  if (allVerts.isEmpty()) return ThreeBoundingBox3D(Vector3D(-1.0, -1.0, -1.0), Vector3D(1.0, 1.0, 1.0))
  var minX = allVerts.first().x
  var maxX = minX
  var minY = allVerts.first().y
  var maxY = minY
  var minZ = allVerts.first().z
  var maxZ = minZ
  for (v in allVerts) {
    if (v.x < minX) minX = v.x
    if (v.x > maxX) maxX = v.x
    if (v.y < minY) minY = v.y
    if (v.y > maxY) maxY = v.y
    if (v.z < minZ) minZ = v.z
    if (v.z > maxZ) maxZ = v.z
  }
  return ThreeBoundingBox3D(Vector3D(minX, minY, minZ), Vector3D(maxX, maxY, maxZ))
}

fun autoFitThreeCamera(
  meshes: List<ThreeMesh3D>,
  fovDegrees: Double = 45.0,
  explicitTarget: Vector3D? = null,
): ThreeCamera3D {
  val box = computeThreeBoundingBox(meshes)
  val maxDim = max(1.0, box.maxDimension)
  val fovRad = fovDegrees * PI / 180.0
  val distance = (maxDim / (2.0 * tan(fovRad / 2.0))) * 1.6
  return ThreeCamera3D(
    yaw = 0.785398,
    pitch = 0.42,
    distance = distance,
    target = explicitTarget ?: box.center,
    fovDegrees = fovDegrees,
  )
}

fun cameraPosition3D(camera: ThreeCamera3D): Vector3D {
  val cosP = cos(camera.pitch)
  return Vector3D(
    x = camera.target.x + camera.distance * cosP * sin(camera.yaw),
    y = camera.target.y + camera.distance * sin(camera.pitch),
    z = camera.target.z + camera.distance * cosP * cos(camera.yaw),
  )
}

fun projectPoint3D(
  point: Vector3D,
  camera: ThreeCamera3D,
  viewportWidth: Double,
  viewportHeight: Double,
): ProjectedPoint2D {
  val eye = cameraPosition3D(camera)
  val forward =
    vectorNormalize(
      Vector3D(camera.target.x - eye.x, camera.target.y - eye.y, camera.target.z - eye.z),
    )
  val worldUp = Vector3D(0.0, 1.0, 0.0)
  val rightRaw = vectorCross(forward, worldUp)
  val right =
    if (vectorMagnitude(rightRaw) < 1e-6) {
      Vector3D(1.0, 0.0, 0.0)
    } else {
      vectorNormalize(rightRaw)
    }
  val up = vectorCross(right, forward)
  val rel = Vector3D(point.x - eye.x, point.y - eye.y, point.z - eye.z)
  val camX = vectorDot(rel, right)
  val camY = vectorDot(rel, up)
  val camZ = vectorDot(rel, forward)
  if (camZ <= 0.05) {
    return ProjectedPoint2D(viewportWidth / 2.0, viewportHeight / 2.0, camZ, visible = false)
  }
  val f = (viewportHeight / 2.0) / tan((camera.fovDegrees * PI / 180.0) / 2.0)
  val sx = viewportWidth / 2.0 + (camX / camZ) * f
  val sy = viewportHeight / 2.0 - (camY / camZ) * f
  return ProjectedPoint2D(sx, sy, camZ, visible = true)
}

class ThreeViewerController(
  val src: String = "model.glb",
  initialMeshes: List<ThreeMesh3D> = listOf(defaultUnitCubeMesh(), defaultPyramidMesh()),
  explicitFormat: ThreeViewerFormat? = null,
  initialLighting: ThreeViewerLighting = ThreeViewerLighting.Studio,
  initialAutoRotate: Boolean = false,
) {
  val format: ThreeViewerFormat = resolveThreeViewerFormat(src, explicitFormat)
  var meshes by mutableStateOf(initialMeshes)
    private set
  var selectedMeshId by mutableStateOf(initialMeshes.firstOrNull()?.id)
    private set
  var camera by mutableStateOf(autoFitThreeCamera(initialMeshes))
    private set
  private var lightingState by mutableStateOf(initialLighting)
  val lighting: ThreeViewerLighting get() = lightingState
  var wireframe by mutableStateOf(true)
    private set
  var showGrid by mutableStateOf(true)
    private set
  var showAxes by mutableStateOf(true)
    private set
  var autoRotate by mutableStateOf(initialAutoRotate)
    private set

  fun orbit(
    deltaYaw: Double,
    deltaPitch: Double,
  ) {
    val nextPitch = (camera.pitch + deltaPitch).coerceIn(-1.45, 1.45)
    camera = camera.copy(yaw = camera.yaw + deltaYaw, pitch = nextPitch)
  }

  fun pan(
    dx: Double,
    dy: Double,
  ) {
    camera =
      camera.copy(
        target = Vector3D(camera.target.x + dx, camera.target.y + dy, camera.target.z),
      )
  }

  fun zoom(factor: Double) {
    if (!factor.isFinite() || factor <= 0.0) return
    camera = camera.copy(distance = (camera.distance * factor).coerceIn(1.0, 50.0))
  }

  fun fitCamera() {
    camera = autoFitThreeCamera(meshes)
  }

  fun selectMesh(id: String?) {
    selectedMeshId = id
  }

  fun setLighting(preset: ThreeViewerLighting) {
    lightingState = preset
  }

  fun toggleWireframe() {
    wireframe = !wireframe
  }

  fun toggleGrid() {
    showGrid = !showGrid
  }

  fun toggleAxes() {
    showAxes = !showAxes
  }

  fun toggleAutoRotate() {
    autoRotate = !autoRotate
  }
}

@Composable
fun MoleculeThreeViewer(
  controller: ThreeViewerController,
  modifier: Modifier = Modifier,
  canvasHeight: Dp = 200.dp,
) {
  val label = t("threeViewer.aria.canvas", "3D model viewer")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = label },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (preset in ThreeViewerLighting.entries) {
        FilterChip(
          selected = controller.lighting == preset,
          onClick = { controller.setLighting(preset) },
          label = { Text(preset.label) },
        )
      }
      FilterChip(selected = controller.wireframe, onClick = { controller.toggleWireframe() }, label = { Text("Wireframe") })
      FilterChip(selected = controller.showGrid, onClick = { controller.toggleGrid() }, label = { Text("Grid") })
      FilterChip(selected = controller.showAxes, onClick = { controller.toggleAxes() }, label = { Text("Axes") })
      OutlinedButton(onClick = { controller.fitCamera() }) { Text("Fit View") }
    }

    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      for (mesh in controller.meshes) {
        FilterChip(
          selected = mesh.id == controller.selectedMeshId,
          onClick = { controller.selectMesh(mesh.id) },
          label = { Text(mesh.name) },
        )
      }
      Text("Format: ${controller.format.ext.uppercase()}", style = MaterialTheme.typography.labelMedium)
    }

    val bgTint =
      when (controller.lighting) {
        ThreeViewerLighting.Studio -> Color(0xFF111827)
        ThreeViewerLighting.Sunset -> Color(0xFF2B192E)
        ThreeViewerLighting.Flat -> Color(0xFF1F2937)
      }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .background(bgTint, RoundedCornerShape(6.dp))
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .pointerInput(Unit) {
            detectDragGestures { change, dragAmount ->
              change.consume()
              controller.orbit(dragAmount.x * -0.01, dragAmount.y * 0.01)
            }
          }.testTag("three-viewer-stage"),
    ) {
      val vw = size.width.toDouble()
      val vh = size.height.toDouble()
      val cam = controller.camera

      if (controller.showGrid) {
        for (i in -3..3) {
          val a = projectPoint3D(Vector3D(i.toDouble(), -1.0, -3.0), cam, vw, vh)
          val b = projectPoint3D(Vector3D(i.toDouble(), -1.0, 3.0), cam, vw, vh)
          if (a.visible && b.visible) {
            drawLine(Color.White.copy(alpha = 0.2f), Offset(a.x.toFloat(), a.y.toFloat()), Offset(b.x.toFloat(), b.y.toFloat()), 1f)
          }
          val c = projectPoint3D(Vector3D(-3.0, -1.0, i.toDouble()), cam, vw, vh)
          val d = projectPoint3D(Vector3D(3.0, -1.0, i.toDouble()), cam, vw, vh)
          if (c.visible && d.visible) {
            drawLine(Color.White.copy(alpha = 0.2f), Offset(c.x.toFloat(), c.y.toFloat()), Offset(d.x.toFloat(), d.y.toFloat()), 1f)
          }
        }
      }

      if (controller.showAxes) {
        val origin = projectPoint3D(Vector3D(0.0, 0.0, 0.0), cam, vw, vh)
        val axX = projectPoint3D(Vector3D(2.0, 0.0, 0.0), cam, vw, vh)
        val axY = projectPoint3D(Vector3D(0.0, 2.0, 0.0), cam, vw, vh)
        val axZ = projectPoint3D(Vector3D(0.0, 0.0, 2.0), cam, vw, vh)
        if (origin.visible) {
          val o = Offset(origin.x.toFloat(), origin.y.toFloat())
          if (axX.visible) drawLine(Color(0xFFEF4444), o, Offset(axX.x.toFloat(), axX.y.toFloat()), 2f)
          if (axY.visible) drawLine(Color(0xFF22C55E), o, Offset(axY.x.toFloat(), axY.y.toFloat()), 2f)
          if (axZ.visible) drawLine(Color(0xFF3B82F6), o, Offset(axZ.x.toFloat(), axZ.y.toFloat()), 2f)
        }
      }

      for (mesh in controller.meshes) {
        val projected = mesh.vertices.map { projectPoint3D(it, cam, vw, vh) }
        val isSelected = mesh.id == controller.selectedMeshId
        val meshColor = if (isSelected) primary else parseStudioColor(mesh.color, Color(0xFF93C5FD))
        if (!controller.wireframe) {
          for ((i0, i1, i2) in mesh.faces) {
            val p0 = projected.getOrNull(i0) ?: continue
            val p1 = projected.getOrNull(i1) ?: continue
            val p2 = projected.getOrNull(i2) ?: continue
            if (p0.visible && p1.visible && p2.visible) {
              val tri =
                Path().apply {
                  moveTo(p0.x.toFloat(), p0.y.toFloat())
                  lineTo(p1.x.toFloat(), p1.y.toFloat())
                  lineTo(p2.x.toFloat(), p2.y.toFloat())
                  close()
                }
              val shadeAlpha =
                when (controller.lighting) {
                  ThreeViewerLighting.Flat -> 0.45f
                  ThreeViewerLighting.Sunset -> 0.55f
                  ThreeViewerLighting.Studio -> 0.38f
                }
              drawPath(tri, meshColor.copy(alpha = shadeAlpha))
            }
          }
        }
        for ((aIdx, bIdx) in mesh.edges) {
          val a = projected.getOrNull(aIdx) ?: continue
          val b = projected.getOrNull(bIdx) ?: continue
          if (a.visible && b.visible) {
            drawLine(
              color = meshColor,
              start = Offset(a.x.toFloat(), a.y.toFloat()),
              end = Offset(b.x.toFloat(), b.y.toFloat()),
              strokeWidth = if (isSelected) 2.5f else 1.5f,
            )
          }
        }
      }
    }
  }
}

// ===========================================================================
// 9. node-editor-panel-{fw}: Inspector primitives + typed socket graph editor
// ===========================================================================

enum class NodeSocketType(
  val label: String,
) {
  Number("Number"),
  String("String"),
  Boolean("Boolean"),
  Color("Color"),
  Vector("Vector"),
}

data class NodeSocketSpec(
  val id: String,
  val name: String,
  val type: NodeSocketType,
  val isOutput: Boolean,
  val defaultValue: Double = 0.0,
)

data class NodeGraphNode(
  val id: String,
  val title: String,
  val kind: String,
  val inputs: List<NodeSocketSpec> = emptyList(),
  val outputs: List<NodeSocketSpec> = emptyList(),
  val parameters: Map<String, Double> = emptyMap(),
  val position: CanvasPoint = CanvasPoint(0.0, 0.0),
)

data class NodeSocketConnection(
  val id: String,
  val fromNodeId: String,
  val fromSocketId: String,
  val toNodeId: String,
  val toSocketId: String,
)

fun areNodeSocketsCompatible(
  from: NodeSocketSpec,
  to: NodeSocketSpec,
): Boolean = from.isOutput && !to.isOutput && from.type == to.type

class NodeGraphController(
  initialNodes: List<NodeGraphNode> = emptyList(),
  initialConnections: List<NodeSocketConnection> = emptyList(),
) {
  var nodes by mutableStateOf(initialNodes)
    private set
  var connections by mutableStateOf(initialConnections)
    private set
  var selectedNodeId by mutableStateOf(initialNodes.firstOrNull()?.id)
    private set
  var lastError by mutableStateOf<String?>(null)
    private set

  private var connCounter = initialConnections.size

  fun selectNode(id: String?) {
    selectedNodeId = id
  }

  fun addNode(node: NodeGraphNode) {
    nodes = nodes + node
  }

  fun setParameter(
    nodeId: String,
    paramKey: String,
    value: Double,
  ) {
    nodes =
      nodes.map { node ->
        if (node.id == nodeId) {
          node.copy(parameters = node.parameters + (paramKey to value))
        } else {
          node
        }
      }
  }

  fun connect(
    fromNodeId: String,
    fromSocketId: String,
    toNodeId: String,
    toSocketId: String,
  ): Boolean {
    if (fromNodeId == toNodeId) {
      lastError = "Cannot connect node to itself"
      return false
    }
    val fromNode = nodes.firstOrNull { it.id == fromNodeId }
    val toNode = nodes.firstOrNull { it.id == toNodeId }
    val fromSocket = fromNode?.outputs?.firstOrNull { it.id == fromSocketId }
    val toSocket = toNode?.inputs?.firstOrNull { it.id == toSocketId }
    if (fromSocket == null || toSocket == null) {
      lastError = "Socket not found"
      return false
    }
    if (!areNodeSocketsCompatible(fromSocket, toSocket)) {
      lastError = "Incompatible socket types: ${fromSocket.type.label} -> ${toSocket.type.label}"
      return false
    }
    val asFlowNodes = nodes.map { FlowNodeData(it.id, it.kind, it.title, it.position) }
    val asFlowEdges = connections.map { FlowEdgeData(it.id, it.fromNodeId, it.toNodeId) }
    if (flowWouldCreateCycle(asFlowNodes, asFlowEdges, fromNodeId, toNodeId)) {
      lastError = "Connection would introduce a cycle"
      return false
    }
    connCounter++
    val filtered = connections.filterNot { it.toNodeId == toNodeId && it.toSocketId == toSocketId }
    connections = filtered + NodeSocketConnection("sock-conn-$connCounter", fromNodeId, fromSocketId, toNodeId, toSocketId)
    lastError = null
    return true
  }

  fun disconnect(connectionId: String) {
    connections = connections.filterNot { it.id == connectionId }
  }

  fun evaluate(): Map<String, Map<String, Double>> {
    val nodeById = nodes.associateBy { it.id }
    val incoming = connections.groupBy { it.toNodeId }
    val memo = mutableMapOf<String, Map<String, Double>>()
    val visiting = mutableSetOf<String>()

    fun evalNode(nodeId: String): Map<String, Double> {
      memo[nodeId]?.let { return it }
      if (!visiting.add(nodeId)) return emptyMap()
      val node = nodeById[nodeId] ?: return emptyMap()
      val inputValues = mutableMapOf<String, Double>()
      for (socket in node.inputs) {
        val conn = incoming[nodeId].orEmpty().firstOrNull { it.toSocketId == socket.id }
        inputValues[socket.id] =
          if (conn != null) {
            evalNode(conn.fromNodeId)[conn.fromSocketId] ?: socket.defaultValue
          } else {
            node.parameters[socket.id] ?: socket.defaultValue
          }
      }
      val outputs =
        when (node.kind) {
          "constant" -> mapOf("out" to (node.parameters["value"] ?: 0.0))
          "add" -> mapOf("out" to ((inputValues["a"] ?: 0.0) + (inputValues["b"] ?: 0.0)))
          "multiply" -> mapOf("out" to ((inputValues["a"] ?: 1.0) * (inputValues["b"] ?: 1.0)))
          "clamp" -> {
            val v = inputValues["value"] ?: 0.0
            val lo = node.parameters["min"] ?: 0.0
            val hi = node.parameters["max"] ?: 1.0
            mapOf("out" to v.coerceIn(min(lo, hi), max(lo, hi)))
          }
          "output" -> mapOf("out" to (inputValues["in"] ?: 0.0))
          else -> {
            val firstIn = inputValues.values.firstOrNull() ?: (node.parameters["value"] ?: 0.0)
            mapOf("out" to firstIn)
          }
        }
      visiting.remove(nodeId)
      memo[nodeId] = outputs
      return outputs
    }

    for (node in nodes) evalNode(node.id)
    return memo
  }
}

@Composable
fun MoleculeNodeEditorSection(
  label: String,
  modifier: Modifier = Modifier,
  trailing: (@Composable () -> Unit)? = null,
  content: @Composable ColumnScope.() -> Unit,
) {
  Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(label.uppercase(), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
      trailing?.invoke()
    }
    content()
  }
}

@Composable
fun <T> MoleculeNodeEditorRadioGroup(
  options: List<Pair<T, String>>,
  value: T,
  onChange: (T) -> Unit,
  modifier: Modifier = Modifier,
) {
  Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
    for ((optionValue, optionLabel) in options) {
      Row(
        modifier =
          Modifier
            .fillMaxWidth()
            .clickable { onChange(optionValue) }
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        RadioButton(selected = optionValue == value, onClick = { onChange(optionValue) })
        Spacer(Modifier.width(6.dp))
        Text(optionLabel, style = MaterialTheme.typography.bodyMedium)
      }
    }
  }
}

@Composable
fun MoleculeNodeEditorSlider(
  label: String,
  value: Double,
  onChange: (Double) -> Unit,
  modifier: Modifier = Modifier,
  valueRange: ClosedFloatingPointRange<Float> = 0f..1f,
  valueDisplay: String = formatStudioDecimal(value, 2),
) {
  MoleculeNodeEditorSection(
    label = label,
    modifier = modifier,
    trailing = { Text(valueDisplay, style = MaterialTheme.typography.labelMedium) },
  ) {
    Slider(
      value = value.toFloat().coerceIn(valueRange.start, valueRange.endInclusive),
      onValueChange = { onChange(it.toDouble()) },
      valueRange = valueRange,
      modifier = Modifier.fillMaxWidth(),
    )
  }
}

@Composable
fun MoleculeNodeEditorToggle(
  title: String,
  checked: Boolean,
  onChange: (Boolean) -> Unit,
  modifier: Modifier = Modifier,
  subtitle: String? = null,
) {
  Row(
    modifier = modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.SpaceBetween,
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Column(modifier = Modifier.weight(1f)) {
      Text(title, style = MaterialTheme.typography.bodyMedium)
      if (!subtitle.isNullOrBlank()) {
        Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
      }
    }
    Switch(checked = checked, onCheckedChange = onChange)
  }
}

@Composable
fun MoleculeNodeEditorPanel(
  title: String,
  modifier: Modifier = Modifier,
  controller: NodeGraphController? = null,
  onClose: (() -> Unit)? = null,
  closeAriaLabel: String = t("nodeEditorPanel.close", "Close panel"),
  footer: (@Composable () -> Unit)? = null,
  inspectorContent: (@Composable ColumnScope.() -> Unit)? = null,
) {
  val outline = MaterialTheme.colorScheme.outlineVariant
  val evaluated = controller?.evaluate().orEmpty()
  val selectedNode = controller?.nodes?.firstOrNull { it.id == controller.selectedNodeId }

  Surface(
    modifier = modifier.fillMaxWidth().border(1.dp, outline, RoundedCornerShape(8.dp)),
    shape = RoundedCornerShape(8.dp),
  ) {
    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
        if (onClose != null) {
          TextButton(
            onClick = onClose,
            modifier = Modifier.semantics { contentDescription = closeAriaLabel },
          ) { Text("Close") }
        }
      }

      if (controller != null) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          for (node in controller.nodes) {
            val outVal = evaluated[node.id]?.get("out")
            val badge = if (outVal != null) " (${formatStudioDecimal(outVal, 2)})" else ""
            FilterChip(
              selected = node.id == controller.selectedNodeId,
              onClick = { controller.selectNode(node.id) },
              label = { Text("${node.title}$badge") },
            )
          }
        }
        controller.lastError?.let { err ->
          Text(err, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelMedium)
        }
        if (selectedNode != null) {
          HorizontalDivider()
          MoleculeNodeEditorSection(label = "Parameters: ${selectedNode.title}") {
            for ((key, paramVal) in selectedNode.parameters) {
              MoleculeNodeEditorSlider(
                label = key,
                value = paramVal,
                onChange = { controller.setParameter(selectedNode.id, key, it) },
                valueRange = -100f..100f,
              )
            }
          }
        }
      }

      if (inspectorContent != null) {
        HorizontalDivider()
        inspectorContent()
      }

      if (footer != null) {
        HorizontalDivider()
        footer()
      }
    }
  }
}
