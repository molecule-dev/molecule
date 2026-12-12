@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.time.Clock

// ===========================================================================
// 1. feature-barcode-scanner-{fw}: Formats, checksum, dedupe, torch, manual
// ===========================================================================

enum class BarcodeSymbology(
  val wire: String,
  val label: String,
) {
  Aztec("aztec", "Aztec"),
  Code128("code_128", "Code 128"),
  Code39("code_39", "Code 39"),
  Code93("code_93", "Code 93"),
  Codabar("codabar", "Codabar"),
  DataMatrix("data_matrix", "Data Matrix"),
  Ean8("ean_8", "EAN-8"),
  Ean13("ean_13", "EAN-13"),
  Itf("itf", "ITF"),
  Pdf417("pdf417", "PDF417"),
  QrCode("qr_code", "QR"),
  UpcA("upc_a", "UPC-A"),
  UpcE("upc_e", "UPC-E"),
}

val DEFAULT_BARCODE_SYMBOLOGIES: List<BarcodeSymbology> =
  listOf(
    BarcodeSymbology.Ean13,
    BarcodeSymbology.UpcA,
    BarcodeSymbology.Code128,
    BarcodeSymbology.QrCode,
  )

enum class BarcodeScannerStatus {
  Idle,
  Starting,
  Scanning,
  Stopped,
  Error,
}

enum class BarcodeScannerErrorCode(
  val wire: String,
) {
  PermissionDenied("permission_denied"),
  NoCamera("no_camera"),
  Unsupported("unsupported"),
  DetectorFailure("detector_failure"),
  FallbackUnavailable("fallback_unavailable"),
}

data class BarcodeScannerError(
  val code: BarcodeScannerErrorCode,
  val message: String,
)

data class BarcodeScanRecord(
  val format: BarcodeSymbology,
  val value: String,
  val timestampMs: Long,
)

fun isValidEan13(code: String): Boolean {
  val trimmed = code.trim()
  if (trimmed.length != 13 || !trimmed.all { it in '0'..'9' }) return false
  var sum = 0
  for (i in 0 until 12) {
    val digit = trimmed[i] - '0'
    sum += if (i % 2 == 0) digit else digit * 3
  }
  val expected = (10 - (sum % 10)) % 10
  return expected == (trimmed[12] - '0')
}

fun isValidUpcA(code: String): Boolean {
  val trimmed = code.trim()
  if (trimmed.length != 12 || !trimmed.all { it in '0'..'9' }) return false
  var sum = 0
  for (i in 0 until 11) {
    val digit = trimmed[i] - '0'
    sum += if (i % 2 == 0) digit * 3 else digit
  }
  val expected = (10 - (sum % 10)) % 10
  return expected == (trimmed[11] - '0')
}

fun isValidEan8(code: String): Boolean {
  val trimmed = code.trim()
  if (trimmed.length != 8 || !trimmed.all { it in '0'..'9' }) return false
  var sum = 0
  for (i in 0 until 7) {
    val digit = trimmed[i] - '0'
    sum += if (i % 2 == 0) digit * 3 else digit
  }
  val expected = (10 - (sum % 10)) % 10
  return expected == (trimmed[7] - '0')
}

fun validateBarcodeValue(
  format: BarcodeSymbology,
  value: String,
): Boolean {
  val trimmed = value.trim()
  if (trimmed.isEmpty()) return false
  return when (format) {
    BarcodeSymbology.Ean13 -> isValidEan13(trimmed)
    BarcodeSymbology.UpcA -> isValidUpcA(trimmed)
    BarcodeSymbology.Ean8 -> isValidEan8(trimmed)
    else -> true
  }
}

class BarcodeScannerController(
  initialFormats: List<BarcodeSymbology> = DEFAULT_BARCODE_SYMBOLOGIES,
  val continuous: Boolean = false,
  val dedupeMs: Long = 1500L,
) {
  var status by mutableStateOf(BarcodeScannerStatus.Scanning)
    private set
  var activeFormats by mutableStateOf(initialFormats.toSet())
    private set
  var torchEnabled by mutableStateOf(false)
    private set
  var history by mutableStateOf<List<BarcodeScanRecord>>(emptyList())
    private set
  var lastResult by mutableStateOf<BarcodeScanRecord?>(null)
    private set
  var lastError by mutableStateOf<BarcodeScannerError?>(null)
    private set
  var manualInput by mutableStateOf("")
  var manualFormat by mutableStateOf(initialFormats.firstOrNull() ?: BarcodeSymbology.Ean13)
  var manualError by mutableStateOf<String?>(null)
    private set

  private var lastEmittedValue: String? = null
  private var lastEmittedTimeMs: Long = Long.MIN_VALUE

  fun start() {
    lastError = null
    status = BarcodeScannerStatus.Scanning
  }

  fun stop() {
    status = BarcodeScannerStatus.Stopped
  }

  fun fail(
    code: BarcodeScannerErrorCode,
    message: String,
  ) {
    lastError = BarcodeScannerError(code, message)
    status = BarcodeScannerStatus.Error
  }

  fun toggleTorch() {
    torchEnabled = !torchEnabled
  }

  fun toggleFormat(format: BarcodeSymbology) {
    val next = if (format in activeFormats) activeFormats - format else activeFormats + format
    if (next.isNotEmpty()) {
      activeFormats = next
      if (manualFormat !in activeFormats) manualFormat = activeFormats.first()
    }
  }

  fun submitDetection(
    format: BarcodeSymbology,
    value: String,
    nowMs: Long = Clock.System.now().toEpochMilliseconds(),
  ): Boolean {
    if (status == BarcodeScannerStatus.Stopped || status == BarcodeScannerStatus.Error) return false
    if (format !in activeFormats) return false
    val cleaned = value.trim()
    if (!validateBarcodeValue(format, cleaned)) return false
    if (lastEmittedValue == cleaned && lastEmittedTimeMs != Long.MIN_VALUE && (nowMs - lastEmittedTimeMs) < dedupeMs) {
      return false
    }
    lastEmittedValue = cleaned
    lastEmittedTimeMs = nowMs
    val record = BarcodeScanRecord(format = format, value = cleaned, timestampMs = nowMs)
    lastResult = record
    history = listOf(record) + history
    if (!continuous) {
      status = BarcodeScannerStatus.Stopped
    }
    return true
  }

  fun submitManualEntry(
    format: BarcodeSymbology = manualFormat,
    value: String = manualInput,
    nowMs: Long = Clock.System.now().toEpochMilliseconds(),
  ): Boolean {
    val cleaned = value.trim()
    if (!validateBarcodeValue(format, cleaned)) {
      manualError = "Invalid ${format.label} code"
      return false
    }
    manualError = null
    val record = BarcodeScanRecord(format = format, value = cleaned, timestampMs = nowMs)
    lastResult = record
    history = listOf(record) + history
    manualInput = ""
    if (!continuous) {
      status = BarcodeScannerStatus.Stopped
    }
    return true
  }

  fun clearHistory() {
    history = emptyList()
    lastResult = null
    lastEmittedValue = null
    lastEmittedTimeMs = Long.MIN_VALUE
  }
}

@Composable
fun MoleculeBarcodeScanner(
  controller: BarcodeScannerController,
  modifier: Modifier = Modifier,
  viewfinderHeight: Dp = 150.dp,
  onScan: (BarcodeScanRecord) -> Unit = {},
) {
  val regionLabel = t("barcodeScanner.aria.region", "Barcode scanner camera view")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val errorColor = MaterialTheme.colorScheme.error
  val statusText =
    when (controller.status) {
      BarcodeScannerStatus.Idle -> "Ready"
      BarcodeScannerStatus.Starting -> t("barcodeScanner.status.starting", "Starting camera…")
      BarcodeScannerStatus.Scanning -> t("barcodeScanner.status.scanning", "Scanning…")
      BarcodeScannerStatus.Stopped -> t("barcodeScanner.status.stopped", "Scan complete")
      BarcodeScannerStatus.Error -> controller.lastError?.message ?: "Scanner error"
    }

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = regionLabel },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (fmt in DEFAULT_BARCODE_SYMBOLOGIES) {
        FilterChip(
          selected = fmt in controller.activeFormats,
          onClick = {
            controller.toggleFormat(fmt)
            if (fmt in controller.activeFormats) controller.manualFormat = fmt
          },
          label = { Text(fmt.label) },
        )
      }
      FilterChip(
        selected = controller.torchEnabled,
        onClick = { controller.toggleTorch() },
        label = { Text(if (controller.torchEnabled) "Torch On" else "Torch Off") },
      )
      OutlinedButton(onClick = {
        if (controller.status == BarcodeScannerStatus.Scanning) controller.stop() else controller.start()
      }) {
        Text(if (controller.status == BarcodeScannerStatus.Scanning) "Stop" else "Start")
      }
    }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(viewfinderHeight)
          .clipToBounds()
          .background(Color(0xFF0F172A), RoundedCornerShape(8.dp))
          .border(1.dp, outline, RoundedCornerShape(8.dp))
          .testTag("barcode-scanner-viewfinder"),
    ) {
      val insetX = size.width * 0.16f
      val insetY = size.height * 0.18f
      val boxW = size.width - insetX * 2f
      val boxH = size.height - insetY * 2f
      drawRect(
        color = if (controller.torchEnabled) Color(0xFFFACC15) else primary,
        topLeft = Offset(insetX, insetY),
        size = Size(boxW, boxH),
        style = Stroke(2.5f),
      )
      if (controller.status == BarcodeScannerStatus.Scanning) {
        drawLine(errorColor, Offset(insetX + 6f, size.height / 2f), Offset(size.width - insetX - 6f, size.height / 2f), 2f)
      }
    }

    Text(statusText, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)

    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(6.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      OutlinedTextField(
        value = controller.manualInput,
        onValueChange = { controller.manualInput = it },
        label = { Text("Manual ${controller.manualFormat.label}") },
        singleLine = true,
        modifier = Modifier.weight(1f).testTag("barcode-manual-input"),
      )
      Button(onClick = {
        if (controller.submitManualEntry()) {
          controller.lastResult?.let(onScan)
        }
      }) { Text("Submit") }
    }

    controller.manualError?.let { err ->
      Text(err, color = errorColor, style = MaterialTheme.typography.labelMedium)
    }

    if (controller.history.isNotEmpty()) {
      Text("History (${controller.history.size})", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
      for (item in controller.history.take(4)) {
        Text("${item.format.label}: ${item.value}", style = MaterialTheme.typography.bodySmall)
      }
    }
  }
}

// ===========================================================================
// 2. feature-graph-view-{fw}: Force/Circular/Grid layout, BFS shortest path
// ===========================================================================

const val GRAPH_DEFAULT_FORCE_ITERATIONS: Int = 200
const val GRAPH_DEFAULT_REPULSION: Double = 800.0
const val GRAPH_DEFAULT_SPRING: Double = 0.05
const val GRAPH_DEFAULT_REST_LENGTH: Double = 80.0
const val GRAPH_DEFAULT_DAMPING: Double = 0.85
const val GRAPH_CONVERGENCE_EPSILON: Double = 0.01

data class GraphViewNode(
  val id: String,
  val label: String,
  val group: String? = null,
  val weight: Double = 1.0,
)

data class GraphViewEdge(
  val id: String,
  val source: String,
  val target: String,
  val weight: Double = 1.0,
  val label: String? = null,
)

enum class GraphViewLayout(
  val label: String,
) {
  Force("Force"),
  Circular("Circular"),
  Grid("Grid"),
}

data class PositionedGraphNode(
  val node: GraphViewNode,
  val x: Double,
  val y: Double,
)

data class GraphForceOptions(
  val iterations: Int = GRAPH_DEFAULT_FORCE_ITERATIONS,
  val repulsion: Double = GRAPH_DEFAULT_REPULSION,
  val spring: Double = GRAPH_DEFAULT_SPRING,
  val restLength: Double = GRAPH_DEFAULT_REST_LENGTH,
  val damping: Double = GRAPH_DEFAULT_DAMPING,
  val seed: Long = 0x9e3779b9L,
)

data class GraphBoundingBox(
  val minX: Double,
  val minY: Double,
  val maxX: Double,
  val maxY: Double,
)

class GraphForceSimulation(
  val nodes: List<GraphViewNode>,
  edges: List<GraphViewEdge>,
  val options: GraphForceOptions = GraphForceOptions(),
) {
  private val n = nodes.size
  private val rand = graphMulberry32(options.seed)
  private val x = DoubleArray(n)
  private val y = DoubleArray(n)
  private val vx = DoubleArray(n)
  private val vy = DoubleArray(n)
  private val edgeA: IntArray
  private val edgeB: IntArray
  private val edgeW: DoubleArray

  init {
    val seedRadius = max(20.0, sqrt(n.toDouble()) * 10.0)
    for (i in 0 until n) {
      val angle = (i.toDouble() / max(1, n)) * PI * 2.0 + rand() * 0.5
      val jitter = 1.0 + rand() * 0.5
      x[i] = cos(angle) * seedRadius * jitter
      y[i] = sin(angle) * seedRadius * jitter
    }
    val idx = nodes.withIndex().associate { it.value.id to it.index }
    val ea = mutableListOf<Int>()
    val eb = mutableListOf<Int>()
    val ew = mutableListOf<Double>()
    for (e in edges) {
      val a = idx[e.source]
      val b = idx[e.target]
      if (a == null || b == null || a == b) continue
      ea.add(a)
      eb.add(b)
      ew.add(e.weight)
    }
    edgeA = ea.toIntArray()
    edgeB = eb.toIntArray()
    edgeW = ew.toDoubleArray()
  }

  fun step(): Double {
    if (n == 0) return 0.0
    val fx = DoubleArray(n)
    val fy = DoubleArray(n)

    for (i in 0 until n) {
      for (j in i + 1 until n) {
        var dx = x[i] - x[j]
        var dy = y[i] - y[j]
        var distSq = dx * dx + dy * dy
        if (distSq < 1e-4) {
          dx = (rand() - 0.5) * 0.1
          dy = (rand() - 0.5) * 0.1
          distSq = dx * dx + dy * dy + 1e-4
        }
        val dist = sqrt(distSq)
        val f = options.repulsion / distSq
        val fxi = (dx / dist) * f
        val fyi = (dy / dist) * f
        fx[i] += fxi
        fy[i] += fyi
        fx[j] -= fxi
        fy[j] -= fyi
      }
    }

    for (k in edgeA.indices) {
      val a = edgeA[k]
      val b = edgeB[k]
      val dx = x[b] - x[a]
      val dy = y[b] - y[a]
      val rawDist = sqrt(dx * dx + dy * dy)
      val dist = if (rawDist == 0.0) 1e-4 else rawDist
      val f = options.spring * (dist - options.restLength) * edgeW[k]
      val fxk = (dx / dist) * f
      val fyk = (dy / dist) * f
      fx[a] += fxk
      fy[a] += fyk
      fx[b] -= fxk
      fy[b] -= fyk
    }

    var maxDispSq = 0.0
    for (i in 0 until n) {
      vx[i] = (vx[i] + fx[i]) * options.damping
      vy[i] = (vy[i] + fy[i]) * options.damping
      x[i] += vx[i]
      y[i] += vy[i]
      val dispSq = vx[i] * vx[i] + vy[i] * vy[i]
      if (dispSq > maxDispSq) maxDispSq = dispSq
    }
    return maxDispSq
  }

  fun snapshot(): List<PositionedGraphNode> = nodes.mapIndexed { i, node -> PositionedGraphNode(node, x[i], y[i]) }
}

fun graphMulberry32(seed: Long): () -> Double {
  var s: UInt = seed.toUInt()
  return {
    s += 0x6d2b79f5u
    var t: UInt = s
    t = (t xor (t shr 15)) * (t or 1u)
    t = t xor (t + (t xor (t shr 7)) * (t or 61u))
    ((t xor (t shr 14)).toDouble()) / 4294967296.0
  }
}

fun graphCircularLayout(
  nodes: List<GraphViewNode>,
  radius: Double = max(40.0, sqrt(nodes.size.toDouble()) * 30.0),
): List<PositionedGraphNode> {
  if (nodes.isEmpty()) return emptyList()
  if (nodes.size == 1) return listOf(PositionedGraphNode(nodes[0], 0.0, 0.0))
  return nodes.mapIndexed { i, node ->
    val angle = (i.toDouble() / nodes.size) * PI * 2.0
    PositionedGraphNode(node, cos(angle) * radius, sin(angle) * radius)
  }
}

fun graphGridLayout(
  nodes: List<GraphViewNode>,
  spacing: Double = 60.0,
): List<PositionedGraphNode> {
  if (nodes.isEmpty()) return emptyList()
  val cols = max(1, ceil(sqrt(nodes.size.toDouble())).toInt())
  val rows = ceil(nodes.size.toDouble() / cols).toInt()
  val offsetX = ((cols - 1) * spacing) / 2.0
  val offsetY = ((rows - 1) * spacing) / 2.0
  return nodes.mapIndexed { i, node ->
    val col = i % cols
    val row = i / cols
    PositionedGraphNode(node, col * spacing - offsetX, row * spacing - offsetY)
  }
}

fun graphForceLayout(
  nodes: List<GraphViewNode>,
  edges: List<GraphViewEdge>,
  options: GraphForceOptions = GraphForceOptions(),
): List<PositionedGraphNode> {
  if (nodes.isEmpty()) return emptyList()
  val sim = GraphForceSimulation(nodes, edges, options)
  var step = 0
  while (step < options.iterations) {
    val maxDispSq = sim.step()
    if (maxDispSq < GRAPH_CONVERGENCE_EPSILON) break
    step++
  }
  return sim.snapshot()
}

fun computeGraphLayout(
  nodes: List<GraphViewNode>,
  edges: List<GraphViewEdge>,
  layout: GraphViewLayout,
  options: GraphForceOptions = GraphForceOptions(),
): List<PositionedGraphNode> =
  when (layout) {
    GraphViewLayout.Circular -> graphCircularLayout(nodes)
    GraphViewLayout.Grid -> graphGridLayout(nodes)
    GraphViewLayout.Force -> graphForceLayout(nodes, edges, options)
  }

fun graphBoundingBox(
  nodes: List<PositionedGraphNode>,
  padding: Double = 40.0,
): GraphBoundingBox? {
  if (nodes.isEmpty()) return null
  var minX = nodes.first().x
  var maxX = minX
  var minY = nodes.first().y
  var maxY = minY
  for (n in nodes) {
    if (n.x < minX) minX = n.x
    if (n.x > maxX) maxX = n.x
    if (n.y < minY) minY = n.y
    if (n.y > maxY) maxY = n.y
  }
  return GraphBoundingBox(minX - padding, minY - padding, maxX + padding, maxY + padding)
}

fun graphShortestPathBfs(
  nodes: List<GraphViewNode>,
  edges: List<GraphViewEdge>,
  startId: String,
  endId: String,
  directed: Boolean = false,
): List<String> {
  val validIds = nodes.map { it.id }.toSet()
  if (startId !in validIds || endId !in validIds) return emptyList()
  if (startId == endId) return listOf(startId)

  val adj = mutableMapOf<String, MutableList<String>>()
  for (id in validIds) adj[id] = mutableListOf()
  for (e in edges) {
    if (e.source in validIds && e.target in validIds) {
      adj.getValue(e.source).add(e.target)
      if (!directed) adj.getValue(e.target).add(e.source)
    }
  }

  val parent = mutableMapOf<String, String?>()
  val queue = ArrayDeque<String>()
  parent[startId] = null
  queue.add(startId)

  while (queue.isNotEmpty()) {
    val cur = queue.removeFirst()
    if (cur == endId) {
      val path = mutableListOf<String>()
      var trace: String? = endId
      while (trace != null) {
        path.add(trace)
        trace = parent[trace]
      }
      path.reverse()
      return path
    }
    for (next in adj[cur].orEmpty()) {
      if (next !in parent) {
        parent[next] = cur
        queue.add(next)
      }
    }
  }
  return emptyList()
}

class GraphViewController(
  initialNodes: List<GraphViewNode>,
  initialEdges: List<GraphViewEdge>,
  initialLayout: GraphViewLayout = GraphViewLayout.Force,
  val forceOptions: GraphForceOptions = GraphForceOptions(),
) {
  var allNodes by mutableStateOf(initialNodes)
    private set
  var allEdges by mutableStateOf(initialEdges)
    private set
  private var layoutState by mutableStateOf(initialLayout)
  val layout: GraphViewLayout get() = layoutState
  var selectedNodeId by mutableStateOf<String?>(null)
    private set
  var filterQuery by mutableStateOf("")
    private set
  var groupFilter by mutableStateOf<String?>(null)
    private set
  var shortestPath by mutableStateOf<List<String>>(emptyList())
    private set
  var zoom by mutableDoubleStateOf(1.0)
    private set
  var panOffset by mutableStateOf(CanvasPoint(0.0, 0.0))
    private set
  var positioned by mutableStateOf(computeGraphLayout(initialNodes, initialEdges, initialLayout, forceOptions))
    private set

  private var simulation: GraphForceSimulation? =
    if (initialLayout == GraphViewLayout.Force) GraphForceSimulation(initialNodes, initialEdges, forceOptions) else null

  fun setLayout(next: GraphViewLayout) {
    layoutState = next
    simulation = if (next == GraphViewLayout.Force) GraphForceSimulation(allNodes, allEdges, forceOptions) else null
    positioned = computeGraphLayout(allNodes, allEdges, next, forceOptions)
  }

  fun stepForce(steps: Int = 10) {
    val sim = simulation ?: GraphForceSimulation(allNodes, allEdges, forceOptions).also { simulation = it }
    repeat(max(1, steps)) { sim.step() }
    positioned = sim.snapshot()
  }

  fun selectNode(id: String?) {
    selectedNodeId = id
  }

  fun setFilter(query: String) {
    filterQuery = query
  }

  fun setGroup(group: String?) {
    groupFilter = group
  }

  fun highlightShortestPath(
    fromId: String,
    toId: String,
    directed: Boolean = false,
  ): List<String> {
    shortestPath = graphShortestPathBfs(visibleNodes().map { it.node }, visibleEdges(), fromId, toId, directed)
    return shortestPath
  }

  fun clearShortestPath() {
    shortestPath = emptyList()
  }

  fun zoomBy(factor: Double) {
    if (factor.isFinite() && factor > 0.0) {
      zoom = (zoom * factor).coerceIn(0.25, 4.0)
    }
  }

  fun panBy(
    dx: Double,
    dy: Double,
  ) {
    panOffset = CanvasPoint(panOffset.x + dx, panOffset.y + dy)
  }

  fun visibleNodes(): List<PositionedGraphNode> {
    val q = filterQuery.trim().lowercase()
    return positioned.filter { item ->
      val groupOk = groupFilter == null || item.node.group == groupFilter
      val queryOk =
        q.isEmpty() ||
          item.node.label
            .lowercase()
            .contains(q) ||
          item.node.id
            .lowercase()
            .contains(q)
      groupOk && queryOk
    }
  }

  fun visibleEdges(): List<GraphViewEdge> {
    val visibleIds = visibleNodes().map { it.node.id }.toSet()
    return allEdges.filter { it.source in visibleIds && it.target in visibleIds }
  }
}

@Composable
fun MoleculeGraphView(
  controller: GraphViewController,
  modifier: Modifier = Modifier,
  canvasHeight: Dp = 190.dp,
  onNodeClick: (GraphViewNode) -> Unit = {},
) {
  val canvasLabel = t("graphView.aria.canvas", "Graph view")
  val emptyLabel = t("graphView.empty", "No nodes to display")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val errorColor = MaterialTheme.colorScheme.error
  val visibleNodes = controller.visibleNodes()
  val visibleEdges = controller.visibleEdges()
  val pathPairs =
    if (controller.shortestPath.size >= 2) {
      controller.shortestPath
        .zipWithNext()
        .flatMap { listOf(it, it.second to it.first) }
        .toSet()
    } else {
      emptySet()
    }

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = canvasLabel },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (mode in GraphViewLayout.entries) {
        FilterChip(
          selected = controller.layout == mode,
          onClick = { controller.setLayout(mode) },
          label = { Text(mode.label) },
        )
      }
      OutlinedButton(onClick = { controller.zoomBy(1.2) }) { Text("Zoom +") }
      OutlinedButton(onClick = { controller.zoomBy(0.8) }) { Text("Zoom -") }
      if (visibleNodes.size >= 2) {
        OutlinedButton(onClick = {
          controller.highlightShortestPath(visibleNodes.first().node.id, visibleNodes.last().node.id)
        }) { Text("Shortest Path") }
      }
    }

    OutlinedTextField(
      value = controller.filterQuery,
      onValueChange = { controller.setFilter(it) },
      label = { Text("Filter nodes") },
      singleLine = true,
      modifier = Modifier.fillMaxWidth().testTag("graph-view-filter"),
    )

    if (visibleNodes.isEmpty()) {
      Text(emptyLabel, style = MaterialTheme.typography.bodyMedium)
    } else {
      FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for (item in visibleNodes) {
          FilterChip(
            selected = item.node.id == controller.selectedNodeId,
            onClick = {
              controller.selectNode(item.node.id)
              onNodeClick(item.node)
            },
            modifier = Modifier.testTag("graph-node-chip-${item.node.id}"),
            label = { Text(item.node.label) },
          )
        }
      }

      if (controller.shortestPath.isNotEmpty()) {
        Text(
          "Path: ${controller.shortestPath.joinToString(" -> ")}",
          style = MaterialTheme.typography.labelMedium,
          color = primary,
        )
      }

      Canvas(
        modifier =
          Modifier
            .fillMaxWidth()
            .height(canvasHeight)
            .clipToBounds()
            .border(1.dp, outline, RoundedCornerShape(6.dp))
            .testTag("graph-view-canvas"),
      ) {
        val box = graphBoundingBox(visibleNodes, padding = 40.0) ?: GraphBoundingBox(-100.0, -100.0, 100.0, 100.0)
        val spanW = max(1.0, box.maxX - box.minX)
        val spanH = max(1.0, box.maxY - box.minY)
        val fitScale = min(size.width / spanW, size.height / spanH) * controller.zoom
        val centerX = (box.minX + box.maxX) / 2.0
        val centerY = (box.minY + box.maxY) / 2.0

        fun mapPoint(
          wx: Double,
          wy: Double,
        ): Offset =
          Offset(
            x = (size.width / 2.0 + (wx - centerX) * fitScale + controller.panOffset.x).toFloat(),
            y = (size.height / 2.0 + (wy - centerY) * fitScale + controller.panOffset.y).toFloat(),
          )

        val posById = visibleNodes.associateBy { it.node.id }
        for (edge in visibleEdges) {
          val a = posById[edge.source] ?: continue
          val b = posById[edge.target] ?: continue
          val onPath = (edge.source to edge.target) in pathPairs
          drawLine(
            color = if (onPath) errorColor else outline,
            start = mapPoint(a.x, a.y),
            end = mapPoint(b.x, b.y),
            strokeWidth = if (onPath) 3.5f else 1.5f,
          )
        }

        val pathSet = controller.shortestPath.toSet()
        for (item in visibleNodes) {
          val r = (8.0 * sqrt(max(0.25, item.node.weight))).toFloat()
          val center = mapPoint(item.x, item.y)
          val color =
            when {
              item.node.id == controller.selectedNodeId -> primary
              item.node.id in pathSet -> errorColor
              else -> primary.copy(alpha = 0.72f)
            }
          drawCircle(color, r, center)
        }
      }
    }
  }
}

// ===========================================================================
// 3. feature-thread-tree-{fw}: Nested discussion tree, collapse, reply, sort
// ===========================================================================

const val DEFAULT_THREAD_COLLAPSED_DEPTH: Int = 4
const val MAX_THREAD_INDENT_DEPTH: Int = 8

data class ThreadComment(
  val id: String,
  val author: String,
  val body: String,
  val createdAtEpochMs: Long = 0L,
  val createdAtLabel: String? = null,
  val score: Int = 0,
  val upvoted: Boolean = false,
  val children: List<ThreadComment> = emptyList(),
)

enum class ThreadSortOrder(
  val label: String,
) {
  Newest("Newest"),
  Top("Top"),
}

fun computeThreadInitialCollapsed(
  comments: List<ThreadComment>,
  threshold: Int = DEFAULT_THREAD_COLLAPSED_DEPTH,
): Set<String> {
  val collapsed = mutableSetOf<String>()

  fun visit(
    nodes: List<ThreadComment>,
    depth: Int,
  ) {
    for (node in nodes) {
      if (depth >= threshold && node.children.isNotEmpty()) {
        collapsed.add(node.id)
      }
      if (node.children.isNotEmpty()) visit(node.children, depth + 1)
    }
  }

  visit(comments, 0)
  return collapsed
}

fun countThreadDescendants(children: List<ThreadComment>): Int {
  var total = 0
  for (child in children) {
    total += 1 + countThreadDescendants(child.children)
  }
  return total
}

fun clampThreadDepth(
  depth: Int,
  maxDepth: Int = MAX_THREAD_INDENT_DEPTH,
): Int = depth.coerceIn(0, maxDepth)

fun sortThreadComments(
  comments: List<ThreadComment>,
  order: ThreadSortOrder,
): List<ThreadComment> {
  val comparator =
    when (order) {
      ThreadSortOrder.Newest -> compareByDescending<ThreadComment> { it.createdAtEpochMs }.thenBy { it.id }
      ThreadSortOrder.Top -> compareByDescending<ThreadComment> { it.score }.thenByDescending { it.createdAtEpochMs }
    }
  return comments
    .sortedWith(comparator)
    .map { it.copy(children = sortThreadComments(it.children, order)) }
}

fun appendThreadReply(
  comments: List<ThreadComment>,
  parentId: String,
  reply: ThreadComment,
): List<ThreadComment> =
  comments.map { node ->
    if (node.id == parentId) {
      node.copy(children = node.children + reply)
    } else if (node.children.isNotEmpty()) {
      node.copy(children = appendThreadReply(node.children, parentId, reply))
    } else {
      node
    }
  }

fun toggleThreadUpvote(
  comments: List<ThreadComment>,
  commentId: String,
): List<ThreadComment> =
  comments.map { node ->
    if (node.id == commentId) {
      val nextUpvoted = !node.upvoted
      node.copy(upvoted = nextUpvoted, score = node.score + if (nextUpvoted) 1 else -1)
    } else if (node.children.isNotEmpty()) {
      node.copy(children = toggleThreadUpvote(node.children, commentId))
    } else {
      node
    }
  }

class ThreadTreeController(
  initialComments: List<ThreadComment>,
  defaultCollapsedDepth: Int = DEFAULT_THREAD_COLLAPSED_DEPTH,
  initialSort: ThreadSortOrder = ThreadSortOrder.Newest,
) {
  var comments by mutableStateOf(initialComments)
    private set
  var collapsedIds by mutableStateOf(computeThreadInitialCollapsed(initialComments, defaultCollapsedDepth))
    private set
  private var sortOrderState by mutableStateOf(initialSort)
  val sortOrder: ThreadSortOrder get() = sortOrderState
  var replyingToId by mutableStateOf<String?>(null)
    private set
  var replyDraft by mutableStateOf("")

  private var replyCounter = 0

  fun isCollapsed(id: String): Boolean = id in collapsedIds

  fun toggleCollapse(id: String): Boolean {
    val nextCollapsed = id !in collapsedIds
    collapsedIds = if (nextCollapsed) collapsedIds + id else collapsedIds - id
    return nextCollapsed
  }

  fun setSortOrder(order: ThreadSortOrder) {
    sortOrderState = order
  }

  fun upvote(commentId: String) {
    comments = toggleThreadUpvote(comments, commentId)
  }

  fun openReply(parentId: String) {
    replyingToId = parentId
    replyDraft = ""
  }

  fun cancelReply() {
    replyingToId = null
    replyDraft = ""
  }

  fun submitReply(
    parentId: String,
    author: String,
    body: String = replyDraft,
    nowMs: Long = Clock.System.now().toEpochMilliseconds(),
  ): ThreadComment? {
    val trimmed = body.trim()
    if (trimmed.isEmpty()) return null
    replyCounter++
    val reply =
      ThreadComment(
        id = "reply-$replyCounter",
        author = author,
        body = trimmed,
        createdAtEpochMs = nowMs,
        createdAtLabel = "just now",
        score = 1,
        upvoted = true,
      )
    comments = appendThreadReply(comments, parentId, reply)
    collapsedIds = collapsedIds - parentId
    replyingToId = null
    replyDraft = ""
    return reply
  }

  fun sortedComments(): List<ThreadComment> = sortThreadComments(comments, sortOrder)
}

@Composable
private fun ThreadTreeNodeRow(
  comment: ThreadComment,
  depth: Int,
  controller: ThreadTreeController,
  replyAuthor: String,
  onReply: (String, ThreadComment) -> Unit,
  onUpvote: (String, Boolean) -> Unit,
  onCollapse: (String, Boolean) -> Unit,
) {
  val collapsed = controller.isCollapsed(comment.id)
  val hiddenCount = if (collapsed) countThreadDescendants(comment.children) else 0
  val indentDp = (clampThreadDepth(depth) * 14).dp
  val guideColor = MaterialTheme.colorScheme.outlineVariant
  val expandSymbol = t("threadTree.expandSymbol", "[+]")
  val collapseSymbol = t("threadTree.collapseSymbol", "[−]")
  val upvoteLabel = t("threadTree.upvote", "Upvote")
  val replyLabel = t("threadTree.reply", "Reply")
  val scoreLabel = t("threadTree.score", "{{count}} points", mapOf("count" to comment.score.toString()))
  val hiddenLabel = t("threadTree.hiddenReplies", "{{count}} hidden", mapOf("count" to hiddenCount.toString()))

  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(start = indentDp)
        .then(
          if (depth > 0) {
            Modifier
              .drawBehind {
                drawLine(guideColor, Offset(0f, 0f), Offset(0f, size.height), strokeWidth = 2f)
              }.padding(start = 8.dp)
          } else {
            Modifier
          },
        ).testTag("thread-comment-${comment.id}"),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    Row(
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      TextButton(
        onClick = {
          val next = controller.toggleCollapse(comment.id)
          onCollapse(comment.id, next)
        },
        modifier = Modifier.testTag("thread-toggle-${comment.id}"),
      ) { Text(if (collapsed) expandSymbol else collapseSymbol) }
      Text(comment.author, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
      Text(scoreLabel, style = MaterialTheme.typography.labelSmall)
      comment.createdAtLabel?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
      if (collapsed && hiddenCount > 0) {
        Text(hiddenLabel, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
      }
    }

    if (!collapsed) {
      Text(comment.body, style = MaterialTheme.typography.bodyMedium)
      Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        FilterChip(
          selected = comment.upvoted,
          onClick = {
            controller.upvote(comment.id)
            onUpvote(comment.id, !comment.upvoted)
          },
          modifier = Modifier.testTag("thread-upvote-${comment.id}"),
          label = { Text(upvoteLabel) },
        )
        TextButton(
          onClick = { controller.openReply(comment.id) },
          modifier = Modifier.testTag("thread-reply-${comment.id}"),
        ) { Text(replyLabel) }
      }

      if (controller.replyingToId == comment.id) {
        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(6.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          OutlinedTextField(
            value = controller.replyDraft,
            onValueChange = { controller.replyDraft = it },
            label = { Text("Write a reply") },
            singleLine = true,
            modifier = Modifier.weight(1f).testTag("thread-reply-input-${comment.id}"),
          )
          Button(onClick = {
            controller.submitReply(comment.id, replyAuthor)?.let { created -> onReply(comment.id, created) }
          }) { Text("Post") }
          TextButton(onClick = { controller.cancelReply() }) { Text("Cancel") }
        }
      }

      for (child in comment.children) {
        ThreadTreeNodeRow(
          comment = child,
          depth = depth + 1,
          controller = controller,
          replyAuthor = replyAuthor,
          onReply = onReply,
          onUpvote = onUpvote,
          onCollapse = onCollapse,
        )
      }
    }
  }
}

@Composable
fun MoleculeThreadTree(
  controller: ThreadTreeController,
  modifier: Modifier = Modifier,
  replyAuthor: String = "You",
  onReply: (String, ThreadComment) -> Unit = { _, _ -> },
  onUpvote: (String, Boolean) -> Unit = { _, _ -> },
  onCollapse: (String, Boolean) -> Unit = { _, _ -> },
) {
  val sorted = controller.sortedComments()
  Surface(
    modifier = modifier.fillMaxWidth().border(1.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(8.dp)),
    shape = RoundedCornerShape(8.dp),
  ) {
    Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("Sort:", style = MaterialTheme.typography.labelMedium)
        for (order in ThreadSortOrder.entries) {
          FilterChip(
            selected = controller.sortOrder == order,
            onClick = { controller.setSortOrder(order) },
            label = { Text(order.label) },
          )
        }
      }
      HorizontalDivider()
      for (comment in sorted) {
        ThreadTreeNodeRow(
          comment = comment,
          depth = 0,
          controller = controller,
          replyAuthor = replyAuthor,
          onReply = onReply,
          onUpvote = onUpvote,
          onCollapse = onCollapse,
        )
      }
    }
  }
}
