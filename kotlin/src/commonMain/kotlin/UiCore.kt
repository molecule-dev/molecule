@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.time.Clock

// --- UIProvider & UIClassMap ---

interface UIProvider {
  val name: String
  val components: Set<String>
}

interface UIClassMapPrimitives {
  fun cn(vararg classes: String?): String =
    classes
      .filterNotNull()
      .map { it.trim() }
      .filter { it.isNotEmpty() }
      .joinToString(" ")

  fun sp(
    prefix: String,
    value: String,
  ): String = "$prefix-$value"

  fun `when`(
    condition: Boolean,
    trueClass: String,
    falseClass: String = "",
  ): String = if (condition) trueClass else falseClass
}

class UIClassMap(
  private val entries: Map<String, String> = emptyMap(),
  private val resolvers: Map<String, (Map<String, Any?>) -> String> = emptyMap(),
) : UIClassMapPrimitives {
  fun get(key: String): String = entries[key].orEmpty()

  fun resolve(
    key: String,
    props: Map<String, Any?> = emptyMap(),
  ): String = resolvers[key]?.invoke(props) ?: entries[key].orEmpty()

  fun keys(): Set<String> = entries.keys + resolvers.keys

  fun allEntries(): Map<String, String> = entries.toMap()

  fun allResolvers(): Map<String, (Map<String, Any?>) -> String> = resolvers.toMap()
}

fun extendClassMap(
  base: UIClassMap,
  overrides: Map<String, String> = emptyMap(),
  resolverOverrides: Map<String, (Map<String, Any?>) -> String> = emptyMap(),
): UIClassMap =
  UIClassMap(
    entries = base.allEntries() + overrides,
    resolvers = base.allResolvers() + resolverOverrides,
  )

fun createEchoClassMap(overrides: Map<String, String> = emptyMap()): UIClassMap {
  val defaults =
    mapOf(
      "button" to "button",
      "input" to "input",
      "card" to "card",
      "badge" to "badge",
      "alert" to "alert",
      "modal" to "modal",
      "toast" to "toast",
      "fieldWrapper" to "fieldWrapper",
      "fieldLabel" to "fieldLabel",
      "fieldHint" to "fieldHint",
      "fieldError" to "fieldError",
    )
  return UIClassMap(
    entries = defaults + overrides,
    resolvers =
      mapOf(
        "button" to { props ->
          val variant = props["variant"]?.toString()
          val size = props["size"]?.toString()
          listOfNotNull("button", variant?.let { "button--$it" }, size?.let { "button--$it" }).joinToString(" ")
        },
        "badge" to { props ->
          val variant = props["variant"]?.toString()
          listOfNotNull("badge", variant?.let { "badge--$it" }).joinToString(" ")
        },
      ),
  )
}

data class FieldLayoutClasses(
  val wrapper: String,
  val label: String,
  val hint: String,
  val error: String,
)

fun fieldLayout(cm: UIClassMap): FieldLayoutClasses =
  FieldLayoutClasses(
    wrapper = cm.get("fieldWrapper"),
    label = cm.get("fieldLabel"),
    hint = cm.get("fieldHint"),
    error = cm.get("fieldError"),
  )

val uiProviderKey = Key<UIProvider>("ui-provider")
val uiClassMapKey = Key<UIClassMap>("ui-class-map")

fun Registry.setUiProvider(provider: UIProvider) = bond(uiProviderKey, provider)

fun Registry.getUiProvider(): UIProvider = getProvider(uiProviderKey)

fun Registry.hasUiProvider(): Boolean = isBonded(uiProviderKey)

fun Registry.setClassMap(classMap: UIClassMap) = bond(uiClassMapKey, classMap)

fun Registry.getClassMap(): UIClassMap =
  get(uiClassMapKey) ?: error("UI class map not configured. Bond a UI class map via setClassMap() first.")

fun Registry.hasClassMap(): Boolean = isBonded(uiClassMapKey)

// --- Automation IDs ---

const val MOL_ID_ATTR = "data-mol-id"

fun molId(
  component: String,
  context: String,
  qualifier: String? = null,
): String {
  val parts = listOfNotNull(component.trim(), context.trim(), qualifier?.trim()?.takeIf { it.isNotEmpty() })
  return parts.joinToString(":")
}

fun molIdProps(id: String): Map<String, String> = mapOf(MOL_ID_ATTR to id)

fun molSelector(id: String): String = """[$MOL_ID_ATTR="${id.replace("\"", "\\\"")}"]"""

fun molSelectorPrefix(prefix: String): String = """[$MOL_ID_ATTR^="${prefix.replace("\"", "\\\"")}"]"""

// --- Overlay Geometry & Contracts ---

enum class OverlayPlacement {
  Top,
  Bottom,
  Left,
  Right,
  TopStart,
  TopEnd,
  BottomStart,
  BottomEnd,
}

enum class OverlayCollision { None, Shift, FlipShift }

enum class OverlayDismissReason { Escape, OutsidePointer, Backdrop, Programmatic }

enum class OverlayLayerKind { Dialog, Popover, Menu, Tooltip, Drawer, Sheet }

data class OverlayFocusOptions(
  val trapFocus: Boolean = false,
  val restoreFocus: Boolean = true,
  val initialFocusId: String? = null,
)

data class OverlayLayerOptions(
  val id: String,
  val kind: OverlayLayerKind = OverlayLayerKind.Popover,
  val dismissOnEscape: Boolean = true,
  val dismissOnOutsidePointer: Boolean = true,
  val modal: Boolean = false,
  val focus: OverlayFocusOptions = OverlayFocusOptions(),
)

data class OverlayRect(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double,
) {
  val right: Double get() = x + width
  val bottom: Double get() = y + height
}

data class OverlayViewport(
  val width: Double,
  val height: Double,
)

data class OverlayAnchorGeometry(
  val placement: OverlayPlacement = OverlayPlacement.Bottom,
  val offset: Double = 8.0,
  val padding: Double = 8.0,
  val collision: OverlayCollision = OverlayCollision.FlipShift,
)

data class OverlayPositionResult(
  val x: Double,
  val y: Double,
  val placement: OverlayPlacement,
  val flipped: Boolean,
)

fun calculateOverlayPosition(
  anchor: OverlayRect,
  surfaceWidth: Double,
  surfaceHeight: Double,
  viewport: OverlayViewport,
  geometry: OverlayAnchorGeometry = OverlayAnchorGeometry(),
): OverlayPositionResult {
  fun rawPosition(p: OverlayPlacement): Pair<Double, Double> =
    when (p) {
      OverlayPlacement.Top -> (anchor.x + (anchor.width - surfaceWidth) / 2.0) to (anchor.y - surfaceHeight - geometry.offset)
      OverlayPlacement.TopStart -> anchor.x to (anchor.y - surfaceHeight - geometry.offset)
      OverlayPlacement.TopEnd -> (anchor.right - surfaceWidth) to (anchor.y - surfaceHeight - geometry.offset)
      OverlayPlacement.Bottom -> (anchor.x + (anchor.width - surfaceWidth) / 2.0) to (anchor.bottom + geometry.offset)
      OverlayPlacement.BottomStart -> anchor.x to (anchor.bottom + geometry.offset)
      OverlayPlacement.BottomEnd -> (anchor.right - surfaceWidth) to (anchor.bottom + geometry.offset)
      OverlayPlacement.Left -> (anchor.x - surfaceWidth - geometry.offset) to (anchor.y + (anchor.height - surfaceHeight) / 2.0)
      OverlayPlacement.Right -> (anchor.right + geometry.offset) to (anchor.y + (anchor.height - surfaceHeight) / 2.0)
    }

  fun opposite(p: OverlayPlacement): OverlayPlacement =
    when (p) {
      OverlayPlacement.Top -> OverlayPlacement.Bottom
      OverlayPlacement.TopStart -> OverlayPlacement.BottomStart
      OverlayPlacement.TopEnd -> OverlayPlacement.BottomEnd
      OverlayPlacement.Bottom -> OverlayPlacement.Top
      OverlayPlacement.BottomStart -> OverlayPlacement.TopStart
      OverlayPlacement.BottomEnd -> OverlayPlacement.TopEnd
      OverlayPlacement.Left -> OverlayPlacement.Right
      OverlayPlacement.Right -> OverlayPlacement.Left
    }

  fun overflowScore(
    x: Double,
    y: Double,
  ): Double {
    val leftOver = (geometry.padding - x).coerceAtLeast(0.0)
    val topOver = (geometry.padding - y).coerceAtLeast(0.0)
    val rightOver = (x + surfaceWidth - (viewport.width - geometry.padding)).coerceAtLeast(0.0)
    val bottomOver = (y + surfaceHeight - (viewport.height - geometry.padding)).coerceAtLeast(0.0)
    return leftOver + topOver + rightOver + bottomOver
  }

  var placement = geometry.placement
  var (x, y) = rawPosition(placement)
  var flipped = false

  if (geometry.collision == OverlayCollision.FlipShift) {
    val currentOverflow = overflowScore(x, y)
    if (currentOverflow > 0.0) {
      val alt = opposite(placement)
      val (ax, ay) = rawPosition(alt)
      val altOverflow = overflowScore(ax, ay)
      if (altOverflow < currentOverflow) {
        placement = alt
        x = ax
        y = ay
        flipped = true
      }
    }
  }

  if (geometry.collision == OverlayCollision.Shift || geometry.collision == OverlayCollision.FlipShift) {
    val maxX = (viewport.width - geometry.padding - surfaceWidth).coerceAtLeast(geometry.padding)
    val maxY = (viewport.height - geometry.padding - surfaceHeight).coerceAtLeast(geometry.padding)
    x = x.coerceIn(geometry.padding, maxX)
    y = y.coerceIn(geometry.padding, maxY)
  }

  return OverlayPositionResult(x = x, y = y, placement = placement, flipped = flipped)
}

// --- ToastCountdown ---

class ToastCountdown(
  private val scope: CoroutineScope,
  private val onDismiss: () -> Unit,
  private val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
  private val delayFn: suspend (Long) -> Unit = { delay(it) },
) {
  private var job: Job? = null
  private var remainingMs: Long = 0L
  private var startedAtMs: Long? = null
  private val pauseReasons = mutableSetOf<String>()
  private var dismissed = false
  private var running = false

  fun start(durationMs: Long) {
    stop()
    dismissed = false
    if (durationMs <= 0L) {
      remainingMs = 0L
      running = false
      return
    }
    remainingMs = durationMs
    running = true
    if (pauseReasons.isEmpty()) {
      schedule()
    }
  }

  fun setPaused(
    reason: String,
    paused: Boolean,
  ) {
    if (dismissed || !running) {
      if (paused) pauseReasons += reason else pauseReasons.remove(reason)
      return
    }
    if (paused) {
      val wasActive = pauseReasons.isEmpty()
      pauseReasons += reason
      if (wasActive) {
        val started = startedAtMs
        if (started != null) {
          remainingMs = (remainingMs - (clock() - started)).coerceAtLeast(0L)
        }
        startedAtMs = null
        job?.cancel()
        job = null
      }
    } else {
      pauseReasons.remove(reason)
      if (pauseReasons.isEmpty() && job == null && !dismissed && remainingMs > 0L) {
        schedule()
      }
    }
  }

  fun remainingMillis(): Long {
    val started = startedAtMs ?: return remainingMs
    return (remainingMs - (clock() - started)).coerceAtLeast(0L)
  }

  fun dismiss() {
    if (dismissed) return
    dismissed = true
    running = false
    job?.cancel()
    job = null
    startedAtMs = null
    remainingMs = 0L
    onDismiss()
  }

  fun stop() {
    running = false
    job?.cancel()
    job = null
    startedAtMs = null
  }

  private fun schedule() {
    val wait = remainingMs
    if (wait <= 0L) {
      dismiss()
      return
    }
    startedAtMs = clock()
    job =
      scope.launch {
        delayFn(wait)
        if (!dismissed && pauseReasons.isEmpty()) {
          dismiss()
        }
      }
  }
}

// --- Canonical Molecule Spinner Mark SVG ---

enum class SpinnerMarkPaint { Gradient, Mono }

data class SpinnerMarkOptions(
  val paint: SpinnerMarkPaint = SpinnerMarkPaint.Gradient,
  val size: Int = 24,
  val gradientId: String = "mol-spinner-grad",
  val colors: List<String> = listOf("#6366f1", "#22d3ee"),
  val durationSeconds: Double = 1.4,
  val className: String? = null,
  val style: String? = null,
  val ariaLabel: String? = null,
)

private fun escapeSvgAttr(value: String): String =
  value
    .replace("&", "&amp;")
    .replace("\"", "&quot;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")

fun moleculeSpinnerMarkSvg(options: SpinnerMarkOptions = SpinnerMarkOptions()): String {
  val strokePaint =
    if (options.paint == SpinnerMarkPaint.Mono) {
      "currentColor"
    } else {
      "url(#${escapeSvgAttr(options.gradientId)})"
    }
  val defs =
    if (options.paint == SpinnerMarkPaint.Mono) {
      ""
    } else {
      val c0 = escapeSvgAttr(options.colors.firstOrNull() ?: "#6366f1")
      val c1 = escapeSvgAttr(options.colors.getOrNull(1) ?: c0)
      """<defs><linearGradient id="${escapeSvgAttr(options.gradientId)}" x1="0%" y1="0%" x2="100%" y2="100%">""" +
        """<stop offset="0%" stop-color="$c0"/><stop offset="100%" stop-color="$c1"/></linearGradient></defs>"""
    }
  val aria =
    if (!options.ariaLabel.isNullOrBlank()) {
      """ role="status" aria-label="${escapeSvgAttr(options.ariaLabel)}""""
    } else {
      """ aria-hidden="true""""
    }
  val cls =
    options.className
      ?.takeIf { it.isNotBlank() }
      ?.let { """ class="${escapeSvgAttr(it)}"""" }
      .orEmpty()
  val sty =
    options.style
      ?.takeIf { it.isNotBlank() }
      ?.let { """ style="${escapeSvgAttr(it)}"""" }
      .orEmpty()
  val dur = "${options.durationSeconds}s"
  val header =
    """<svg xmlns="http://www.w3.org/2000/svg" width="${options.size}" height="${options.size}" """ +
      """viewBox="0 0 24 24" fill="none"$cls$sty$aria>"""
  return header +
    defs +
    """<circle cx="12" cy="12" r="9" stroke="$strokePaint" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="42 18">""" +
    """<animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="$dur" repeatCount="indefinite"/>""" +
    """</circle></svg>"""
}

// --- Kit Field Change Event ---

data class KitFieldChangeEvent<T>(
  val name: String,
  val value: T,
  val previousValue: T? = null,
  val source: String = "user",
)

fun isFieldChangeEvent(event: Any?): Boolean = event is KitFieldChangeEvent<*>
