package dev.molecule

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

// ============================================================================
// 1. @molecule/app-inline-style-dom
// ============================================================================

/**
 * Exact unitless CSS property names matching React DOM (`react-dom` / `@molecule/app-inline-style-dom`),
 * including React's exact vendor-prefixed spellings (such as `WebKitBoxFlexGroup`, `MozLineClamp`,
 * and `msGridRowSpan`).
 */
val UNITLESS_CSS_PROPERTIES: Set<String> =
  setOf(
    "animationIterationCount",
    "aspectRatio",
    "borderImageOutset",
    "borderImageSlice",
    "borderImageWidth",
    "boxFlex",
    "boxFlexGroup",
    "boxOrdinalGroup",
    "columnCount",
    "columns",
    "flex",
    "flexGrow",
    "flexPositive",
    "flexShrink",
    "flexNegative",
    "flexOrder",
    "gridArea",
    "gridRow",
    "gridRowEnd",
    "gridRowSpan",
    "gridRowStart",
    "gridColumn",
    "gridColumnEnd",
    "gridColumnSpan",
    "gridColumnStart",
    "fontWeight",
    "lineClamp",
    "lineHeight",
    "opacity",
    "order",
    "orphans",
    "scale",
    "tabSize",
    "widows",
    "zIndex",
    "zoom",
    "fillOpacity",
    "floodOpacity",
    "stopOpacity",
    "strokeDasharray",
    "strokeDashoffset",
    "strokeMiterlimit",
    "strokeOpacity",
    "strokeWidth",
    "MozAnimationIterationCount",
    "MozBoxFlex",
    "MozBoxFlexGroup",
    "MozLineClamp",
    "msAnimationIterationCount",
    "msFlex",
    "msZoom",
    "msFlexGrow",
    "msFlexNegative",
    "msFlexOrder",
    "msFlexPositive",
    "msFlexShrink",
    "msGridColumn",
    "msGridColumnSpan",
    "msGridRow",
    "msGridRowSpan",
    "WebkitAnimationIterationCount",
    "WebkitBoxFlex",
    "WebKitBoxFlexGroup",
    "WebkitBoxOrdinalGroup",
    "WebkitColumnCount",
    "WebkitColumns",
    "WebkitFlex",
    "WebkitFlexGrow",
    "WebkitFlexPositive",
    "WebkitFlexShrink",
    "WebkitLineClamp",
  )

private val UPPERCASE_CSS_CHAR = Regex("[A-Z]")
private val LEADING_MS_PREFIX = Regex("^ms-")
private val IMPORTANT_SUFFIX = Regex("""\s*!\s*important$""", RegexOption.IGNORE_CASE)

/**
 * Converts a React camelCase or vendor-prefixed property name into its CSS property name.
 * Custom properties (`--*`) preserve their exact casing, and `ms*` becomes `-ms-*`.
 */
fun toCssPropertyName(name: String): String {
  if (name.startsWith("--")) return name
  val kebab = UPPERCASE_CSS_CHAR.replace(name) { "-${it.value}" }.lowercase()
  return LEADING_MS_PREFIX.replace(kebab, "-ms-")
}

/** Background declarations produced for `style.coverImage`. */
data class CoverImageStyle(
  val backgroundImage: String?,
  val backgroundSize: String = "cover",
  val backgroundPosition: String = "center",
)

private fun escapeCssQuotedString(value: String): String =
  buildString(value.length) {
    for (ch in value) {
      when (ch) {
        '"', '\\', '\n', '\r', '\u000C' -> {
          append('\\')
          append(ch.code.toString(16))
          append(' ')
        }
        else -> append(ch)
      }
    }
  }

/** Builds the web background declarations for a cover image URI. */
fun coverImageStyle(url: String?): CoverImageStyle =
  CoverImageStyle(
    backgroundImage = if (url.isNullOrEmpty()) null else """url("${escapeCssQuotedString(url)}")""",
    backgroundSize = "cover",
    backgroundPosition = "center",
  )

private fun formatCssNumericValue(value: Number): String {
  val asDouble = value.toDouble()
  if (asDouble == 0.0) return "0"
  val asLong = asDouble.toLong()
  if (asLong.toDouble() == asDouble && abs(asDouble) < 1e15) {
    return asLong.toString()
  }
  return asDouble.toString()
}

private fun expandStyleDeclarations(style: Map<String, Any?>?): List<Pair<String, String>>? {
  if (style == null) return null
  val rawEntries = mutableListOf<Pair<String, Any?>>()
  for ((name, value) in style) {
    if (name == "coverImage") {
      val cover = coverImageStyle(value as? String)
      rawEntries += "backgroundImage" to cover.backgroundImage
      rawEntries += "backgroundSize" to cover.backgroundSize
      rawEntries += "backgroundPosition" to cover.backgroundPosition
    } else {
      rawEntries += name to value
    }
  }
  val declarations = mutableListOf<Pair<String, String>>()
  for ((name, value) in rawEntries) {
    if (value == null || value is Boolean || value == "") continue
    val cssName = toCssPropertyName(name)
    val text =
      when (value) {
        is Number -> {
          val d = value.toDouble()
          if (!d.isFinite()) continue
          val formatted = formatCssNumericValue(value)
          val needsUnit = d != 0.0 && !name.startsWith("--") && name !in UNITLESS_CSS_PROPERTIES
          if (needsUnit) "${formatted}px" else formatted
        }
        else -> value.toString().trim()
      }
    declarations += cssName to text
  }
  return declarations
}

/**
 * Serializes a React-shaped inline style map into a CSS declaration string.
 * Returns `null` when [style] is `null` or produces no declarations.
 */
fun reactStyleText(
  style: Map<String, Any?>?,
  space: String = "",
): String? {
  val parts = expandStyleDeclarations(style)
  if (parts.isNullOrEmpty()) return null
  return parts.joinToString(";$space") { (name, text) -> "$name:$space$text" }
}

/** Normalizes a React-shaped style map into CSS property names and string values. */
fun toStyleProps(style: Map<String, Any?>?): Map<String, String>? {
  val parts = expandStyleDeclarations(style) ?: return null
  val out = linkedMapOf<String, String>()
  for ((name, value) in parts) {
    out[name] = value
  }
  return out
}

/** Minimal CSSOM inline-style surface used by [InlineStyleBinding]. */
interface CssStyleDeclaration {
  fun getPropertyValue(name: String): String

  fun getPropertyPriority(name: String): String

  fun setProperty(
    name: String,
    value: String,
    priority: String = "",
  )

  fun removeProperty(name: String): String

  fun entries(): Map<String, Pair<String, String>>
}

private val FOUR_SIDE_SHORTHANDS: Map<String, List<String>> =
  mapOf(
    "margin" to listOf("margin-top", "margin-right", "margin-bottom", "margin-left"),
    "padding" to listOf("padding-top", "padding-right", "padding-bottom", "padding-left"),
    "inset" to listOf("top", "right", "bottom", "left"),
    "border-width" to listOf("border-top-width", "border-right-width", "border-bottom-width", "border-left-width"),
    "border-style" to listOf("border-top-style", "border-right-style", "border-bottom-style", "border-left-style"),
    "border-color" to listOf("border-top-color", "border-right-color", "border-bottom-color", "border-left-color"),
    "border-radius" to
      listOf(
        "border-top-left-radius",
        "border-top-right-radius",
        "border-bottom-right-radius",
        "border-bottom-left-radius",
      ),
  )

private val TWO_PART_SHORTHANDS: Map<String, List<String>> =
  mapOf(
    "gap" to listOf("row-gap", "column-gap"),
    "overflow" to listOf("overflow-x", "overflow-y"),
  )

/**
 * Pure-Kotlin CSSOM-like inline style declaration with shorthand/longhand expansion,
 * priority tracking (`!important`), and optional CSS value validation.
 */
class MutableCssStyleDeclaration(
  private val validator: (propertyName: String, value: String) -> Boolean = { _, _ -> true },
) : CssStyleDeclaration {
  private val values = linkedMapOf<String, String>()
  private val priorities = linkedMapOf<String, String>()

  override fun getPropertyValue(name: String): String {
    val four = FOUR_SIDE_SHORTHANDS[name]
    if (four != null) {
      val longhands = four.map { values[it] }
      if (longhands.any { it.isNullOrEmpty() }) return ""
      val t = longhands[0]!!
      val r = longhands[1]!!
      val b = longhands[2]!!
      val l = longhands[3]!!
      return when {
        t == r && r == b && b == l -> t
        t == b && r == l -> "$t $r"
        r == l -> "$t $r $b"
        else -> "$t $r $b $l"
      }
    }
    val two = TWO_PART_SHORTHANDS[name]
    if (two != null) {
      val a = values[two[0]]
      val b = values[two[1]]
      if (a.isNullOrEmpty() || b.isNullOrEmpty()) return ""
      return if (a == b) a else "$a $b"
    }
    return values[name].orEmpty()
  }

  override fun getPropertyPriority(name: String): String {
    val longhands = FOUR_SIDE_SHORTHANDS[name] ?: TWO_PART_SHORTHANDS[name]
    if (longhands != null) {
      val p = longhands.map { priorities[it].orEmpty() }
      return if (p.all { it == "important" }) "important" else ""
    }
    return priorities[name].orEmpty()
  }

  override fun setProperty(
    name: String,
    value: String,
    priority: String,
  ) {
    val trimmed = value.trim()
    val normPriority = if (priority.equals("important", ignoreCase = true)) "important" else ""
    if (trimmed.isEmpty()) {
      removeProperty(name)
      return
    }
    if (!validator(name, trimmed)) return
    val four = FOUR_SIDE_SHORTHANDS[name]
    if (four != null) {
      val tokens = trimmed.split(Regex("\\s+")).filter { it.isNotEmpty() }
      val expanded =
        when (tokens.size) {
          1 -> listOf(tokens[0], tokens[0], tokens[0], tokens[0])
          2 -> listOf(tokens[0], tokens[1], tokens[0], tokens[1])
          3 -> listOf(tokens[0], tokens[1], tokens[2], tokens[1])
          4 -> tokens
          else -> return
        }
      for (i in four.indices) {
        values[four[i]] = expanded[i]
        priorities[four[i]] = normPriority
      }
      return
    }
    val two = TWO_PART_SHORTHANDS[name]
    if (two != null) {
      val tokens = trimmed.split(Regex("\\s+")).filter { it.isNotEmpty() }
      val expanded =
        when (tokens.size) {
          1 -> listOf(tokens[0], tokens[0])
          2 -> tokens
          else -> return
        }
      for (i in two.indices) {
        values[two[i]] = expanded[i]
        priorities[two[i]] = normPriority
      }
      return
    }
    values[name] = trimmed
    priorities[name] = normPriority
  }

  override fun removeProperty(name: String): String {
    val previous = getPropertyValue(name)
    val longhands = FOUR_SIDE_SHORTHANDS[name] ?: TWO_PART_SHORTHANDS[name]
    if (longhands != null) {
      for (prop in longhands) {
        values.remove(prop)
        priorities.remove(prop)
      }
    } else {
      values.remove(name)
      priorities.remove(name)
    }
    return previous
  }

  override fun entries(): Map<String, Pair<String, String>> = values.mapValues { (k, v) -> v to priorities[k].orEmpty() }
}

private data class AppliedStyleDeclaration(
  val text: String,
  val value: String,
  val priority: String,
)

/**
 * Tracks inline style declarations applied to a [CssStyleDeclaration], preserving externally
 * written properties, honoring `!important`, and re-applying surviving longhands when an
 * overlapping shorthand is removed.
 */
class InlineStyleBinding(
  private val css: CssStyleDeclaration,
  initialStyle: Map<String, Any?>? = null,
) {
  private var applied = linkedMapOf<String, AppliedStyleDeclaration>()

  init {
    update(initialStyle)
  }

  fun update(next: Map<String, Any?>?) {
    val parts = (expandStyleDeclarations(next) ?: emptyList()).filter { (_, value) -> value.isNotEmpty() }
    val names = parts.mapTo(mutableSetOf()) { it.first }
    val external = mutableSetOf<String>()
    for ((name, prev) in applied) {
      if (css.getPropertyValue(name) != prev.value || css.getPropertyPriority(name) != prev.priority) {
        external += name
      }
    }
    for (name in applied.keys) {
      if (name !in names && name !in external) {
        css.setProperty(name, "")
      }
    }

    val retained = linkedMapOf<String, AppliedStyleDeclaration>()
    val written = linkedMapOf<String, String>()
    for ((name, text) in parts) {
      val previous = applied[name]
      if (previous?.text == text && name in external) {
        retained[name] = previous
        continue
      }
      val importantMatch = IMPORTANT_SUFFIX.find(text)
      val value = if (importantMatch != null) text.substring(0, importantMatch.range.first).trim() else text
      val priority = if (importantMatch != null) "important" else ""
      val before = css.getPropertyValue(name)
      val beforePriority = css.getPropertyPriority(name)
      css.setProperty(name, value, priority)
      val after = css.getPropertyValue(name)
      val afterPriority = css.getPropertyPriority(name)
      val accepted =
        after != before ||
          afterPriority != beforePriority ||
          (after == value && afterPriority == priority) ||
          (previous != null && after == previous.value && afterPriority == previous.priority)
      if (accepted) {
        written[name] = text
      }
    }

    for ((name, text) in written) {
      val value = css.getPropertyValue(name)
      if (value.isNotEmpty()) {
        retained[name] = AppliedStyleDeclaration(text = text, value = value, priority = css.getPropertyPriority(name))
      }
    }
    applied = retained
  }

  fun destroy() {
    update(null)
  }
}

/** Creates an [InlineStyleBinding] for [css] with optional [style]. */
fun bindInlineStyle(
  css: CssStyleDeclaration,
  style: Map<String, Any?>? = null,
): InlineStyleBinding = InlineStyleBinding(css, style)

// ============================================================================
// 2. @molecule/app-overlay-dom
// ============================================================================

/** Web DOM overlay kinds; [Toast] is passive and never blocks interactive overlays. */
enum class DomOverlayKind { Modal, Popover, Menu, Tooltip, Toast }

/** Pointer event phase that triggers outside-pointer dismissal. */
enum class OutsideDismissPhase { Start, Activate }

/** Virtual DOM element node tracked by [OverlayDocumentHost]. */
data class OverlayElementNode(
  val id: String,
  val connected: Boolean = true,
  val focusable: Boolean = false,
  val parentId: String? = null,
  val rect: OverlayRect = OverlayRect(0.0, 0.0, 0.0, 0.0),
  val offsetWidth: Double? = null,
)

/** Document-scoped host model for overlay focus, containment, and body scroll locking. */
class OverlayDocumentHost(
  val id: String = "document",
  var viewportWidth: Double = 1280.0,
  var viewportHeight: Double = 800.0,
  var scrollX: Double = 0.0,
  var scrollY: Double = 0.0,
) {
  private val nodes = linkedMapOf<String, OverlayElementNode>()
  val bodyStyle: MutableCssStyleDeclaration = MutableCssStyleDeclaration()
  var activeElementId: String? = null
    private set
  val focusHistory: MutableList<String> = mutableListOf()

  fun registerNode(node: OverlayElementNode) {
    nodes[node.id] = node
  }

  fun setConnected(
    nodeId: String,
    connected: Boolean,
  ) {
    val existing = nodes[nodeId] ?: return
    nodes[nodeId] = existing.copy(connected = connected)
  }

  fun node(nodeId: String?): OverlayElementNode? = nodeId?.let { nodes[it] }

  fun isConnected(nodeId: String?): Boolean = node(nodeId)?.connected == true

  fun contains(
    ancestorId: String,
    targetId: String?,
  ): Boolean {
    if (targetId == null) return false
    var cursor: String? = targetId
    val visited = mutableSetOf<String>()
    while (cursor != null && visited.add(cursor)) {
      if (cursor == ancestorId) return true
      cursor = nodes[cursor]?.parentId
    }
    return false
  }

  fun focus(nodeId: String) {
    if (nodes[nodeId]?.connected == true) {
      activeElementId = nodeId
      focusHistory += nodeId
    }
  }

  fun focusablesIn(rootIds: List<String>): List<String> =
    nodes.values
      .filter { candidate ->
        candidate.connected && candidate.focusable && rootIds.any { root -> contains(root, candidate.id) }
      }.map { it.id }

  fun parentOf(nodeId: String): String? = nodes[nodeId]?.parentId
}

/** Focus trap and opener-restoration options for one DOM overlay layer. */
data class DomOverlayFocusConfig(
  val trap: Boolean = false,
  val restoreOpener: Boolean = true,
  val restoreTargetId: String? = null,
  val initialFocusId: String? = null,
)

/** Live options supplied to [OverlayLayerStack.sync] for an overlay surface. */
data class DomOverlayLayerSpec(
  val id: String,
  val surfaceId: String,
  val kind: DomOverlayKind = DomOverlayKind.Popover,
  val open: Boolean = true,
  val lockScroll: Boolean = false,
  val dismissOnEscape: Boolean = true,
  val dismissOnBackdrop: Boolean = false,
  val outsidePhase: OutsideDismissPhase? = null,
  val insideElementIds: Set<String> = emptySet(),
  val anchorId: String? = null,
  val logicalParentId: String? = null,
  val focus: DomOverlayFocusConfig? = null,
  val onDismiss: (OverlayDismissReason) -> Unit = {},
)

/**
 * Document-scoped overlay layer manager (`@molecule/app-overlay-dom`):
 * - reference-counted body scroll lock preserving original inline overflow + priority
 * - logical parent and anchor-containment ownership
 * - topmost-only Escape, backdrop, and outside-pointer dismissal (without mousedown+click double dismiss)
 * - Tab focus trap spanning surface + owned child portals
 * - foreground-only initial focus and opener restoration
 * - passive [DomOverlayKind.Toast] never blocks modals
 */
class OverlayLayerStack(
  val document: OverlayDocumentHost,
  private val focusScheduler: (focusAction: () -> Unit, transition: String) -> Unit = { action, _ -> action() },
) {
  private class LayerEntry(
    var spec: DomOverlayLayerSpec,
    var parent: LayerEntry? = null,
    var openerId: String? = null,
    var holdsScrollLock: Boolean = false,
  )

  private val entries = mutableListOf<LayerEntry>()
  private var scrollLockRefCount = 0
  private var savedOverflowValue: String = ""
  private var savedOverflowPriority: String = ""
  private var dismissedOnMouseDown = false

  fun activeLayerIds(): List<String> = entries.map { it.spec.id }

  fun scrollLockCount(): Int = scrollLockRefCount

  fun parentLayerIdOf(layerId: String): String? =
    entries
      .firstOrNull { it.spec.id == layerId }
      ?.parent
      ?.spec
      ?.id

  fun topInteractiveLayerId(): String? = top { isInteractive(it) }?.spec?.id

  fun sync(spec: DomOverlayLayerSpec) {
    val existing = entries.firstOrNull { it.spec.id == spec.id }
    val surfaceConnected = spec.open && document.isConnected(spec.surfaceId)
    if (!surfaceConnected) {
      if (existing != null) releaseEntry(existing)
      return
    }
    if (existing != null) {
      existing.spec = spec
      updateOwnership()
      syncScrollLock(existing)
    } else {
      val entry = LayerEntry(spec = spec)
      entries += entry
      updateOwnership()

      val oldestChildIndex = entries.indexOfFirst { candidate -> isInteractive(candidate) && ownedBy(candidate, entry) }
      if (oldestChildIndex == -1) {
        entry.openerId = document.activeElementId?.takeIf { document.isConnected(it) }
      } else {
        entry.openerId = entries[oldestChildIndex].openerId
        entries.removeAt(entries.lastIndex)
        entries.add(oldestChildIndex, entry)
      }
      syncScrollLock(entry)
      focusOnOpen(entry)
    }
  }

  fun release(layerId: String) {
    val existing = entries.firstOrNull { it.spec.id == layerId } ?: return
    releaseEntry(existing)
  }

  fun handleEscape(): Boolean {
    val entry =
      top { candidate ->
        candidate.spec.kind == DomOverlayKind.Modal ||
          (candidate.spec.kind != DomOverlayKind.Toast && candidate.spec.dismissOnEscape)
      } ?: return false
    if (!entry.spec.dismissOnEscape) return false
    entry.spec.onDismiss(OverlayDismissReason.Escape)
    return true
  }

  fun dismissBackdrop(layerId: String): Boolean {
    val entry =
      top { candidate ->
        candidate.spec.kind == DomOverlayKind.Modal ||
          (candidate.spec.kind != DomOverlayKind.Toast && candidate.spec.dismissOnBackdrop)
      } ?: return false
    if (entry.spec.id != layerId || !entry.spec.dismissOnBackdrop) return false
    entry.spec.onDismiss(OverlayDismissReason.Backdrop)
    return true
  }

  fun handlePointerDown(composedPathIds: List<String>): Boolean {
    dismissedOnMouseDown = dismissOutside(OutsideDismissPhase.Start, composedPathIds)
    return dismissedOnMouseDown
  }

  fun handleClick(
    composedPathIds: List<String>,
    detail: Int = 1,
  ): Boolean {
    val alreadyDismissed = detail > 0 && dismissedOnMouseDown
    dismissedOnMouseDown = false
    if (alreadyDismissed) return false
    return dismissOutside(OutsideDismissPhase.Activate, composedPathIds)
  }

  fun handleTab(shiftKey: Boolean = false): Boolean {
    val entry = top { candidate -> isInteractive(candidate) && candidate.spec.focus?.trap == true } ?: return false
    val rootIds = roots(entry)
    val focusables = document.focusablesIn(rootIds)
    val first = focusables.firstOrNull()
    val last = focusables.lastOrNull()
    val active = document.activeElementId
    if (first == null || last == null) {
      document.focus(entry.spec.surfaceId)
      return true
    }
    val boundary = if (shiftKey) first else last
    val insideRoots = rootIds.any { root -> document.contains(root, active) }
    if (active == boundary || !insideRoots) {
      document.focus(if (shiftKey) last else first)
      return true
    }
    return false
  }

  private fun isInteractive(entry: LayerEntry): Boolean = entry.spec.kind != DomOverlayKind.Toast

  private fun top(matches: (LayerEntry) -> Boolean): LayerEntry? {
    for (index in entries.lastIndex downTo 0) {
      val entry = entries[index]
      if (document.isConnected(entry.spec.surfaceId) && matches(entry)) {
        return entry
      }
    }
    return null
  }

  private fun ownedBy(
    entry: LayerEntry,
    ancestor: LayerEntry,
  ): Boolean {
    var cursor = entry.parent
    while (cursor != null) {
      if (cursor === ancestor) return true
      cursor = cursor.parent
    }
    return false
  }

  private fun updateOwnership() {
    for (entry in entries) {
      fun canOwn(candidate: LayerEntry): Boolean = candidate !== entry && isInteractive(candidate) && !ownedBy(candidate, entry)

      val logical =
        entry.spec.logicalParentId?.let { parentId ->
          entries.firstOrNull { candidate -> candidate.spec.id == parentId && canOwn(candidate) }
        }
      if (logical != null) {
        entry.parent = logical
        continue
      }

      entry.parent = null
      var anchorCursor = entry.spec.anchorId
      val visited = mutableSetOf<String>()
      while (anchorCursor != null && visited.add(anchorCursor)) {
        val owner = entries.firstOrNull { candidate -> candidate.spec.surfaceId == anchorCursor && canOwn(candidate) }
        if (owner != null) {
          entry.parent = owner
          break
        }
        anchorCursor = document.parentOf(anchorCursor)
      }
    }
  }

  private fun roots(entry: LayerEntry): List<String> =
    buildList {
      add(entry.spec.surfaceId)
      for (candidate in entries) {
        if (document.isConnected(candidate.spec.surfaceId) && isInteractive(candidate) && ownedBy(candidate, entry)) {
          add(candidate.spec.surfaceId)
        }
      }
    }

  private fun focusInitial(entry: LayerEntry) {
    val rootIds = roots(entry)
    val explicit = entry.spec.focus?.initialFocusId
    val target =
      if (explicit != null && document.isConnected(explicit) && rootIds.any { document.contains(it, explicit) }) {
        explicit
      } else {
        document.focusablesIn(rootIds).firstOrNull() ?: entry.spec.surfaceId
      }
    document.focus(target)
  }

  private fun focusOnOpen(entry: LayerEntry) {
    if (!isInteractive(entry) || entry.spec.focus == null) return
    focusScheduler(
      {
        if (top { isInteractive(it) } === entry && entry.spec.focus != null) {
          focusInitial(entry)
        }
      },
      "open",
    )
  }

  private fun syncScrollLock(entry: LayerEntry) {
    val shouldLock = isInteractive(entry) && entry.spec.lockScroll
    if (shouldLock == entry.holdsScrollLock) return
    if (shouldLock) {
      if (scrollLockRefCount == 0) {
        savedOverflowValue = document.bodyStyle.getPropertyValue("overflow")
        savedOverflowPriority = document.bodyStyle.getPropertyPriority("overflow")
        document.bodyStyle.setProperty("overflow", "hidden", savedOverflowPriority)
      }
      scrollLockRefCount++
      entry.holdsScrollLock = true
    } else {
      releaseScrollLock(entry)
    }
  }

  private fun releaseScrollLock(entry: LayerEntry) {
    if (!entry.holdsScrollLock) return
    entry.holdsScrollLock = false
    scrollLockRefCount = (scrollLockRefCount - 1).coerceAtLeast(0)
    if (scrollLockRefCount == 0) {
      document.bodyStyle.setProperty("overflow", savedOverflowValue, savedOverflowPriority)
    }
  }

  private fun dismissOutside(
    phase: OutsideDismissPhase,
    composedPathIds: List<String>,
  ): Boolean {
    val entry =
      top { candidate ->
        candidate.spec.kind == DomOverlayKind.Modal ||
          (candidate.spec.kind != DomOverlayKind.Toast && candidate.spec.outsidePhase != null)
      } ?: return false
    if (entry.spec.outsidePhase != phase) return false
    val insideIds = entry.spec.insideElementIds
    if (insideIds.any { !document.isConnected(it) }) return false
    val protectedRoots = insideIds + roots(entry)
    if (protectedRoots.any { nodeId -> nodeId in composedPathIds }) return false
    entry.spec.onDismiss(OverlayDismissReason.OutsidePointer)
    return true
  }

  private fun releaseEntry(entry: LayerEntry) {
    val index = entries.indexOf(entry)
    if (index < 0) return
    val above = entries.subList(index + 1, entries.size).toList()
    val descendants = above.filter { candidate -> ownedBy(candidate, entry) }
    val closingPortals = descendants.filter { it.spec.kind != DomOverlayKind.Modal }.toSet()
    val foreground =
      above.none { candidate ->
        document.isConnected(candidate.spec.surfaceId) && isInteractive(candidate) && candidate !in closingPortals
      }
    val releasedSurfaces =
      buildList {
        add(entry.spec.surfaceId)
        for (child in descendants) {
          if (!document.isConnected(child.spec.surfaceId) || child in closingPortals) {
            add(child.spec.surfaceId)
          }
        }
      }

    entries.removeAt(index)
    updateOwnership()
    releaseScrollLock(entry)

    for (candidate in above) {
      val opener = candidate.openerId
      if (opener != null && releasedSurfaces.any { root -> document.contains(root, opener) }) {
        candidate.openerId = entry.openerId
      }
    }

    val focusCfg = entry.spec.focus
    if (!isInteractive(entry) || !foreground || focusCfg == null || (!focusCfg.restoreOpener && focusCfg.restoreTargetId == null)) {
      return
    }
    val previousTop = top { candidate -> isInteractive(candidate) && candidate !in closingPortals }
    focusScheduler(
      {
        val currentTop = top { isInteractive(it) }
        if (currentTop != null && currentTop !== previousTop && currentTop !in closingPortals) return@focusScheduler
        val targetId = focusCfg.restoreTargetId ?: entry.openerId
        val remainingTrap =
          top { candidate ->
            isInteractive(candidate) && candidate.spec.focus?.trap == true && candidate !in closingPortals
          }
        if (
          targetId != null &&
          document.isConnected(targetId) &&
          (remainingTrap == null || roots(remainingTrap).any { root -> document.contains(root, targetId) })
        ) {
          document.focus(targetId)
        } else if (remainingTrap != null) {
          focusInitial(remainingTrap)
        }
      },
      "close",
    )
  }
}

/** Alignment along the cross axis for anchored dropdown menus. */
enum class DropdownAlign { Start, Center, End }

/** Absolute page-space coordinates for an anchored dropdown menu. */
data class DropdownOffset(
  val top: Double,
  val left: Double,
)

/** Measures an overlay position in page coordinates by applying viewport placement + scroll offsets. */
fun measureOverlayPosition(
  anchor: OverlayRect,
  surfaceWidth: Double,
  surfaceHeight: Double,
  viewport: OverlayViewport,
  geometry: OverlayAnchorGeometry = OverlayAnchorGeometry(),
  scrollX: Double = 0.0,
  scrollY: Double = 0.0,
): OverlayPositionResult {
  val pos = calculateOverlayPosition(anchor, surfaceWidth, surfaceHeight, viewport, geometry)
  return pos.copy(x = pos.x + scrollX, y = pos.y + scrollY)
}

/** Places a tooltip inside its viewport with the canonical 8px offset and 8px padding (`Shift`). */
fun measureTooltipPosition(
  anchor: OverlayRect,
  surfaceWidth: Double,
  surfaceHeight: Double,
  viewport: OverlayViewport,
  placement: OverlayPlacement = OverlayPlacement.Top,
  scrollX: Double = 0.0,
  scrollY: Double = 0.0,
): OverlayPositionResult =
  measureOverlayPosition(
    anchor = anchor,
    surfaceWidth = surfaceWidth,
    surfaceHeight = surfaceHeight,
    viewport = viewport,
    geometry =
      OverlayAnchorGeometry(
        placement = placement,
        offset = 8.0,
        padding = 8.0,
        collision = OverlayCollision.Shift,
      ),
    scrollX = scrollX,
    scrollY = scrollY,
  )

/** Calculates anchored dropdown menu offsets with canonical 4px default gap and scroll offsets. */
fun calculateDropdownPosition(
  trigger: OverlayRect,
  menuWidth: Double,
  menuHeight: Double,
  placement: OverlayPlacement = OverlayPlacement.BottomStart,
  align: DropdownAlign = DropdownAlign.Start,
  offset: Double = 4.0,
  scrollX: Double = 0.0,
  scrollY: Double = 0.0,
): DropdownOffset {
  val effectivePlacement =
    when (placement) {
      OverlayPlacement.Top ->
        when (align) {
          DropdownAlign.Start -> OverlayPlacement.TopStart
          DropdownAlign.Center -> OverlayPlacement.Top
          DropdownAlign.End -> OverlayPlacement.TopEnd
        }
      OverlayPlacement.Bottom ->
        when (align) {
          DropdownAlign.Start -> OverlayPlacement.BottomStart
          DropdownAlign.Center -> OverlayPlacement.Bottom
          DropdownAlign.End -> OverlayPlacement.BottomEnd
        }
      else -> placement
    }
  val pos =
    calculateOverlayPosition(
      anchor = trigger,
      surfaceWidth = menuWidth,
      surfaceHeight = menuHeight,
      viewport = OverlayViewport(0.0, 0.0),
      geometry =
        OverlayAnchorGeometry(
          placement = effectivePlacement,
          offset = offset,
          padding = 0.0,
          collision = OverlayCollision.None,
        ),
    )
  return DropdownOffset(top = pos.y + scrollY, left = pos.x + scrollX)
}

/** Returns true when a pointer event's composed path reached neither the trigger nor the overlay surface. */
fun isOutsideOverlay(
  composedPathIds: List<String>,
  triggerId: String,
  surfaceId: String,
): Boolean = triggerId !in composedPathIds && surfaceId !in composedPathIds

// ============================================================================
// 3. @molecule/app-pointer-events-dom
// ============================================================================

/** Touch slop threshold in CSS pixels before scroll negotiation locks or yields. */
const val TOUCH_SLOP: Double = 8.0

/** Long-press touch activation delay in milliseconds. */
const val LONG_PRESS_MS: Long = 500L

enum class PointerKind { Mouse, Touch, Pen }

enum class DragAxis { Both, Horizontal, Vertical }

enum class TouchStartMode { Immediate, LongPress }

enum class WheelZoomMode { Off, Ctrl, Always }

enum class WheelZoomDirection { In, Out }

/** Minimal DOM/SVG node description used by [PointerDragController] for hit-testing and bounds. */
data class PointerTargetNode(
  val id: String,
  val tagName: String = "div",
  val role: String? = null,
  val contentEditable: Boolean = false,
  val hasHref: Boolean = false,
  val parent: PointerTargetNode? = null,
  val isSvgGroup: Boolean = false,
  val ownerSvgViewport: OverlayRect? = null,
  val bounds: OverlayRect = OverlayRect(0.0, 0.0, 100.0, 100.0),
)

/** Normalized pointer event payload for [PointerDragController]. */
data class DomPointerEvent(
  val eventId: String,
  val pointerId: Int,
  val clientX: Double,
  val clientY: Double,
  val button: Int = 0,
  val pointerType: PointerKind = PointerKind.Mouse,
  val isPrimary: Boolean = true,
  val target: PointerTargetNode? = null,
  val altKey: Boolean = false,
  val ctrlKey: Boolean = false,
  val metaKey: Boolean = false,
  val shiftKey: Boolean = false,
  val timestampMs: Long = 0L,
)

/** Sample emitted for pointer drag start, move, end, and cancel transitions. */
data class DragPointSample(
  val x: Double,
  val y: Double,
  val dx: Double,
  val dy: Double,
  val bounds: OverlayRect,
  val altKey: Boolean = false,
  val ctrlKey: Boolean = false,
  val metaKey: Boolean = false,
  val shiftKey: Boolean = false,
)

/** Incremental 2-finger pinch zoom sample relative to the host viewport. */
data class PinchZoomSample(
  val fromX: Double,
  val fromY: Double,
  val atX: Double,
  val atY: Double,
  val factor: Double,
)

/** Focal wheel zoom sample relative to the host viewport. */
data class FocalWheelZoomSample(
  val atX: Double,
  val atY: Double,
  val deltaY: Double,
  val deltaMode: Int,
)

/** Drag gesture callbacks and touch negotiation policy. */
data class PointerDragCallbacks(
  val axis: DragAxis = DragAxis.Both,
  val touchStart: TouchStartMode = TouchStartMode.Immediate,
  val onStart: (DragPointSample) -> Unit = {},
  val onMove: (DragPointSample) -> Unit = {},
  val onEnd: (DragPointSample) -> Unit = {},
  val onCancel: ((DragPointSample) -> Unit)? = null,
)

/** Zoom gesture callbacks for 2-finger touch pinch and focal wheel input. */
data class PointerZoomCallbacks(
  val wheel: WheelZoomMode = WheelZoomMode.Ctrl,
  val onPinch: (PinchZoomSample) -> Unit = {},
  val onWheelZoom: (FocalWheelZoomSample) -> Unit = {},
)

/** Shared per-document claim, press-target, and drag-passthrough registry. */
class PointerEventClaimRegistry {
  private val claimedEvents = mutableSetOf<String>()
  private val pressTargetIds = mutableSetOf<String>()
  private val passthroughIds = mutableSetOf<String>()

  fun isClaimed(eventId: String): Boolean = eventId in claimedEvents

  fun claim(eventId: String): Boolean = claimedEvents.add(eventId)

  fun markPressTarget(
    nodeId: String,
    enabled: Boolean = true,
  ) {
    if (enabled) pressTargetIds += nodeId else pressTargetIds.remove(nodeId)
  }

  fun isPressTarget(nodeId: String): Boolean = nodeId in pressTargetIds

  fun setDragPassthrough(
    nodeId: String,
    enabled: Boolean = true,
  ) {
    if (enabled) passthroughIds += nodeId else passthroughIds.remove(nodeId)
  }

  fun isDragPassthrough(nodeId: String): Boolean = nodeId in passthroughIds
}

private val INTERACTIVE_CONTROL_TAGS = setOf("button", "input", "textarea", "select", "label")
private val INTERACTIVE_CONTROL_ROLES = setOf("button", "link")

/**
 * Unified pointer drag + 2-finger pinch controller (`@molecule/app-pointer-events-dom`):
 * - primary-button single-claim across nested hosts
 * - interactive control & `contentEditable` exclusion with per-node `dragPassthrough`
 * - SVG `<g>` viewport bounds delegation via `ownerSvgViewport`
 * - touch scroll negotiation (`TOUCH_SLOP = 8`, `LONG_PRESS_MS = 500`, axis lock)
 * - 2-finger pinch takeover and seamless 1-finger drag resume when one finger lifts
 */
class PointerDragController(
  val host: PointerTargetNode,
  private var drag: PointerDragCallbacks? = null,
  private var zoom: PointerZoomCallbacks? = null,
  val claims: PointerEventClaimRegistry = PointerEventClaimRegistry(),
  private val touchActionNone: Boolean = false,
) {
  private data class PinchPair(
    val x: Double,
    val y: Double,
    val distance: Double,
  )

  private class DragSession(
    val pointerId: Int,
    val down: DomPointerEvent,
    val ownsTouch: Boolean,
    val longPressDeadlineMs: Long?,
    var axisChosen: Boolean,
    var acquired: Boolean = false,
    var last: DragPointSample? = null,
  )

  private var activeDrag: DragSession? = null
  private val touchContacts = linkedMapOf<Int, DomPointerEvent>()
  private var previousPinch: PinchPair? = null
  private var rebasedContact: DomPointerEvent? = null
  private var touchSequenceActive = false

  val isDragging: Boolean get() = activeDrag?.acquired == true
  val isPinching: Boolean get() = touchContacts.size >= 2

  fun update(
    nextDrag: PointerDragCallbacks? = this.drag,
    nextZoom: PointerZoomCallbacks? = this.zoom,
  ) {
    if (zoom != null && nextZoom == null) {
      cancelTouchSequence(cancelDrag = true)
    }
    if (nextDrag == null) {
      finishDrag(released = null, takenOver = false)
    }
    drag = nextDrag
    zoom = nextZoom
  }

  fun pointerDown(event: DomPointerEvent): Boolean {
    val activeHandlers = drag
    val activeZoom = zoom
    if (activeHandlers == null && activeZoom == null) return false
    if (event.button != 0) return false
    if (claims.isClaimed(event.eventId)) return false
    val target = event.target ?: host
    if (isInsideExcludedControl(target)) return false

    if (event.pointerType == PointerKind.Touch && activeZoom != null) {
      if (!touchSequenceActive) {
        if (!event.isPrimary || activeDrag != null) return false
        claims.claim(event.eventId)
        touchSequenceActive = true
        touchContacts[event.pointerId] = event
        if (activeHandlers != null) {
          beginDrag(event, activeHandlers, ownsTouch = true, resumed = false)
        }
        return true
      } else {
        claims.claim(event.eventId)
        if (event.pointerId !in touchContacts) {
          touchContacts[event.pointerId] = event
          if (touchContacts.size == 2) {
            val pair = currentTouchPair()
            if (pair != null) {
              previousPinch = measurePinch(pair.first, pair.second)
              rebasedContact = null
              finishDrag(released = null, takenOver = true)
            }
          }
        }
        return true
      }
    }

    if (activeHandlers == null || touchSequenceActive || !event.isPrimary) return false
    claims.claim(event.eventId)
    val current = activeDrag
    if (current != null && current.pointerId != event.pointerId) return false
    if (current != null) finishDrag(released = null, takenOver = false)
    beginDrag(event, activeHandlers, ownsTouch = false, resumed = false)
    return true
  }

  fun onTimerTick(nowMs: Long) {
    val session = activeDrag ?: return
    val deadline = session.longPressDeadlineMs ?: return
    if (!session.acquired && nowMs >= deadline) {
      acquireDrag(session)
    }
  }

  fun pointerMove(event: DomPointerEvent) {
    if (touchSequenceActive && event.pointerId in touchContacts) {
      touchContacts[event.pointerId] = event
      val pair = currentTouchPair()
      if (pair == null && rebasedContact != null) {
        val origin = rebasedContact!!
        rebasedContact = null
        val handlers = drag
        if (handlers != null) {
          val resumed = beginDrag(origin, handlers, ownsTouch = true, resumed = true)
          deliverDragMove(resumed, event)
        }
        return
      }
      if (pair != null && (event.pointerId == pair.first.pointerId || event.pointerId == pair.second.pointerId)) {
        val next = measurePinch(pair.first, pair.second)
        val from = previousPinch
        previousPinch = next
        if (from != null && from.distance > 0.0 && next.distance > 0.0) {
          val factor = next.distance / from.distance
          if (factor != 1.0 || from.x != next.x || from.y != next.y) {
            zoom?.onPinch?.invoke(
              PinchZoomSample(
                fromX = from.x,
                fromY = from.y,
                atX = next.x,
                atY = next.y,
                factor = factor,
              ),
            )
          }
        }
        return
      }
    }

    val session = activeDrag ?: return
    if (session.pointerId != event.pointerId) return
    deliverDragMove(session, event)
  }

  fun pointerUp(event: DomPointerEvent) {
    if (touchSequenceActive && event.pointerId in touchContacts) {
      val priorPair = currentTouchPair()
      touchContacts.remove(event.pointerId)
      val remainingValues = touchContacts.values.toList()
      val remaining = remainingValues.firstOrNull()
      val substitute = remainingValues.getOrNull(1)
      if (remaining == null) {
        if (activeDrag?.pointerId == event.pointerId) {
          finishDrag(released = event, takenOver = false)
        }
        cancelTouchSequence(cancelDrag = false)
      } else if (
        priorPair != null &&
        (priorPair.first.pointerId == event.pointerId || priorPair.second.pointerId == event.pointerId)
      ) {
        previousPinch = if (substitute != null) measurePinch(remaining, substitute) else null
        rebasedContact = if (substitute != null) null else remaining
      }
      return
    }

    val session = activeDrag ?: return
    if (session.pointerId == event.pointerId) {
      finishDrag(released = event, takenOver = false)
    }
  }

  fun pointerCancel(event: DomPointerEvent) {
    if (touchSequenceActive && event.pointerId in touchContacts) {
      cancelTouchSequence(cancelDrag = true)
      return
    }
    val session = activeDrag ?: return
    if (session.pointerId == event.pointerId) {
      finishDrag(released = null, takenOver = false)
    }
  }

  fun cancel() {
    cancelTouchSequence(cancelDrag = true)
    finishDrag(released = null, takenOver = false)
  }

  private fun viewportBounds(): OverlayRect = if (host.isSvgGroup && host.ownerSvgViewport != null) host.ownerSvgViewport else host.bounds

  private fun sampleFor(
    down: DomPointerEvent,
    current: DomPointerEvent,
  ): DragPointSample {
    val bounds = viewportBounds()
    return DragPointSample(
      x = current.clientX - bounds.x,
      y = current.clientY - bounds.y,
      dx = current.clientX - down.clientX,
      dy = current.clientY - down.clientY,
      bounds = bounds,
      altKey = current.altKey,
      ctrlKey = current.ctrlKey,
      metaKey = current.metaKey,
      shiftKey = current.shiftKey,
    )
  }

  private fun isInsideExcludedControl(target: PointerTargetNode): Boolean {
    var cursor: PointerTargetNode? = target
    var reachedHost = false
    val visited = mutableSetOf<String>()
    while (cursor != null && visited.add(cursor.id)) {
      if (cursor.id == host.id) {
        reachedHost = true
        break
      }
      if (!claims.isDragPassthrough(cursor.id)) {
        val tag = cursor.tagName.lowercase()
        val isInteractive =
          claims.isPressTarget(cursor.id) ||
            tag in INTERACTIVE_CONTROL_TAGS ||
            (tag == "a" && cursor.hasHref) ||
            (cursor.role?.lowercase() in INTERACTIVE_CONTROL_ROLES) ||
            cursor.contentEditable
        if (isInteractive) return true
      }
      cursor = cursor.parent
    }
    return !reachedHost
  }

  private fun beginDrag(
    down: DomPointerEvent,
    handlers: PointerDragCallbacks,
    ownsTouch: Boolean,
    resumed: Boolean,
  ): DragSession {
    val isTouch = down.pointerType == PointerKind.Touch
    val isLongPress = isTouch && !resumed && handlers.touchStart == TouchStartMode.LongPress
    val axisChosen =
      isLongPress ||
        handlers.axis == DragAxis.Both ||
        (isTouch && (ownsTouch || touchActionNone))
    val session =
      DragSession(
        pointerId = down.pointerId,
        down = down,
        ownsTouch = ownsTouch,
        longPressDeadlineMs = if (isLongPress) down.timestampMs + LONG_PRESS_MS else null,
        axisChosen = axisChosen,
      )
    activeDrag = session
    if (!isLongPress) {
      acquireDrag(session)
    }
    return session
  }

  private fun acquireDrag(session: DragSession) {
    if (activeDrag !== session || session.acquired) return
    session.acquired = true
    val first = sampleFor(session.down, session.down)
    session.last = first
    drag?.onStart?.invoke(first)
  }

  private fun shouldYieldTouch(
    session: DragSession,
    clientX: Double,
    clientY: Double,
  ): Boolean {
    if (session.down.pointerType != PointerKind.Touch) return false
    if (session.acquired && session.axisChosen) return false
    val dx = abs(clientX - session.down.clientX)
    val dy = abs(clientY - session.down.clientY)
    if (max(dx, dy) <= TOUCH_SLOP) return false
    if (!session.acquired) return true
    session.axisChosen = true
    val axis = drag?.axis ?: DragAxis.Both
    return when (axis) {
      DragAxis.Horizontal -> dy > dx
      DragAxis.Vertical -> dx > dy
      DragAxis.Both -> false
    }
  }

  private fun deliverDragMove(
    session: DragSession,
    event: DomPointerEvent,
  ) {
    if (activeDrag !== session) return
    if (shouldYieldTouch(session, event.clientX, event.clientY)) {
      finishDrag(released = null, takenOver = false)
      return
    }
    if (session.acquired) {
      val next = sampleFor(session.down, event)
      session.last = next
      drag?.onMove?.invoke(next)
    }
  }

  private fun finishDrag(
    released: DomPointerEvent?,
    takenOver: Boolean,
  ) {
    val session = activeDrag ?: return
    activeDrag = null
    val last = session.last ?: return
    val handlers = drag ?: return
    when {
      released != null -> handlers.onEnd(sampleFor(session.down, released))
      takenOver -> (handlers.onCancel ?: handlers.onEnd).invoke(last)
      else -> handlers.onCancel?.invoke(last)
    }
  }

  private fun currentTouchPair(): Pair<DomPointerEvent, DomPointerEvent>? {
    if (touchContacts.size < 2) return null
    val iterator = touchContacts.values.iterator()
    return iterator.next() to iterator.next()
  }

  private fun measurePinch(
    first: DomPointerEvent,
    second: DomPointerEvent,
  ): PinchPair {
    val bounds = viewportBounds()
    val dx = first.clientX - second.clientX
    val dy = first.clientY - second.clientY
    return PinchPair(
      x = (first.clientX + second.clientX) / 2.0 - bounds.x,
      y = (first.clientY + second.clientY) / 2.0 - bounds.y,
      distance = sqrt(dx * dx + dy * dy),
    )
  }

  private fun cancelTouchSequence(cancelDrag: Boolean) {
    if (!touchSequenceActive) return
    touchSequenceActive = false
    touchContacts.clear()
    previousPinch = null
    rebasedContact = null
    if (cancelDrag) finishDrag(released = null, takenOver = false)
  }
}

/** Normalized wheel event payload for [WheelZoomController]. */
data class DomWheelEvent(
  val eventId: String,
  val deltaY: Double,
  val deltaMode: Int = 0,
  val clientX: Double = 0.0,
  val clientY: Double = 0.0,
  val ctrlKey: Boolean = false,
  val defaultPrevented: Boolean = false,
)

/**
 * Handles non-passive Ctrl-wheel zoom steps and focal wheel zoom with `deltaMode` validation
 * and single-claim deduplication (`@molecule/app-pointer-events-dom`).
 */
class WheelZoomController(
  val claims: PointerEventClaimRegistry = PointerEventClaimRegistry(),
) {
  fun handleCtrlWheel(
    event: DomWheelEvent,
    onStep: ((WheelZoomDirection) -> Unit)?,
  ): Boolean {
    if (onStep == null || event.defaultPrevented || claims.isClaimed(event.eventId)) return false
    if (!event.ctrlKey || !event.deltaY.isFinite() || event.deltaY == 0.0) return false
    claims.claim(event.eventId)
    onStep(if (event.deltaY < 0.0) WheelZoomDirection.In else WheelZoomDirection.Out)
    return true
  }

  fun handleFocalWheel(
    event: DomWheelEvent,
    viewportBounds: OverlayRect,
    zoom: PointerZoomCallbacks?,
  ): Boolean {
    if (zoom == null || zoom.wheel == WheelZoomMode.Off) return false
    if (event.defaultPrevented || claims.isClaimed(event.eventId)) return false
    if (zoom.wheel == WheelZoomMode.Ctrl && !event.ctrlKey) return false
    if (event.deltaMode !in 0..2) return false
    if (!event.deltaY.isFinite() || event.deltaY == 0.0) return false
    if (!event.clientX.isFinite() || !event.clientY.isFinite()) return false
    claims.claim(event.eventId)
    zoom.onWheelZoom(
      FocalWheelZoomSample(
        atX = event.clientX - viewportBounds.x,
        atY = event.clientY - viewportBounds.y,
        deltaY = event.deltaY,
        deltaMode = event.deltaMode,
      ),
    )
    return true
  }
}

/** Normalized hover transition event for [PointerHoverController]. */
data class DomHoverEvent(
  val type: String,
  val pointerType: PointerKind? = null,
  val relatedTargetInsideHost: Boolean = false,
)

/**
 * Tracks enter/leave hover transitions while ignoring touch pointers and their synthetic
 * compatibility mouse events, resuming when a subsequent mouse or pen pointer arrives.
 */
class PointerHoverController(
  var onEnter: ((DomHoverEvent) -> Unit)? = null,
  var onLeave: ((DomHoverEvent) -> Unit)? = null,
) {
  var isHovered: Boolean = false
    private set
  private var fromTouch: Boolean = false

  fun dispatch(
    entered: Boolean,
    event: DomHoverEvent,
  ): Boolean {
    if (event.relatedTargetInsideHost) return false
    val isPointerEvent = event.pointerType != null || event.type.startsWith("pointer")
    if (isPointerEvent) {
      fromTouch = event.pointerType == PointerKind.Touch
      if (fromTouch) return false
    } else if (fromTouch) {
      return false
    }
    if (isHovered == entered) return false
    isHovered = entered
    if (entered) onEnter?.invoke(event) else onLeave?.invoke(event)
    return true
  }
}

// ============================================================================
// 4. @molecule/app-react-ui-kit-components
// ============================================================================

/** Metadata specification for one shared primitive in `@molecule/app-react-ui-kit-components`. */
data class UiKitComponentSpec(
  val name: String,
  val slotNames: List<String>,
  val usesOverlay: Boolean = false,
  val usesIcon: Boolean = false,
  val interactive: Boolean = true,
)

/** All 13 shared component specifications bound by `createUiKit(hosts)`. */
val UI_KIT_SHARED_COMPONENTS: List<UiKitComponentSpec> =
  listOf(
    UiKitComponentSpec("Accordion", listOf("root", "item", "trigger", "content"), usesIcon = true),
    UiKitComponentSpec("Alert", listOf("root", "icon", "title", "description", "dismiss"), usesIcon = true),
    UiKitComponentSpec("Avatar", listOf("root", "image", "fallback"), interactive = false),
    UiKitComponentSpec("Checkbox", listOf("root", "input", "label")),
    UiKitComponentSpec("Pagination", listOf("root", "prev", "page", "next"), usesIcon = true),
    UiKitComponentSpec("RadioGroup", listOf("root", "item", "input", "label")),
    UiKitComponentSpec("Select", listOf("root", "field", "icon", "option"), usesIcon = true),
    UiKitComponentSpec("Spinner", listOf("root", "mark"), interactive = false),
    UiKitComponentSpec("Switch", listOf("root", "button", "thumb", "checkField")),
    UiKitComponentSpec("Table", listOf("root", "header", "rows", "cell", "empty"), usesIcon = true),
    UiKitComponentSpec("Tabs", listOf("root", "list", "tab", "panel")),
    UiKitComponentSpec("Textarea", listOf("root", "field", "label", "error")),
    UiKitComponentSpec("Toast", listOf("surface", "icon", "title", "description", "dismiss"), usesOverlay = true, usesIcon = true),
  )

/** Host adapter contract supplied by a web or React Native renderer to [createUiKit]. */
data class UiKitHostContract(
  val platform: String,
  val boxTag: String = "div",
  val textTag: String = "span",
  val pressableTag: String = "button",
  val fieldTag: String = "input",
  val hideCollapsedPanels: Boolean = false,
  val animateToastExit: Boolean = false,
  val renderIcon: (name: String, className: String?) -> String = { iconName, _ -> "<icon name=\"$iconName\"/>" },
  val focusStaysWithin: (hostId: String, relatedId: String?) -> Boolean = { hostId, relatedId -> hostId == relatedId },
)

/** Renderer-neutral virtual tree produced by a bound kit component. */
data class UiKitRenderedNode(
  val component: String,
  val tag: String,
  val className: String,
  val attributes: Map<String, String> = emptyMap(),
  val children: List<UiKitRenderedNode> = emptyList(),
  val text: String? = null,
)

/** One shared UI kit primitive bound to a concrete [UiKitHostContract]. */
data class BoundUiKitComponent(
  val spec: UiKitComponentSpec,
  val hostPlatform: String,
  val render: (props: Map<String, Any?>) -> UiKitRenderedNode,
)

/** The 13 shared primitives bound to one platform's [UiKitHostContract]. */
data class BoundUiKit(
  val hosts: UiKitHostContract,
  val components: Map<String, BoundUiKitComponent>,
) {
  val accordion: BoundUiKitComponent get() = components.getValue("Accordion")
  val alert: BoundUiKitComponent get() = components.getValue("Alert")
  val avatar: BoundUiKitComponent get() = components.getValue("Avatar")
  val checkbox: BoundUiKitComponent get() = components.getValue("Checkbox")
  val pagination: BoundUiKitComponent get() = components.getValue("Pagination")
  val radioGroup: BoundUiKitComponent get() = components.getValue("RadioGroup")
  val select: BoundUiKitComponent get() = components.getValue("Select")
  val spinner: BoundUiKitComponent get() = components.getValue("Spinner")
  val switch: BoundUiKitComponent get() = components.getValue("Switch")
  val table: BoundUiKitComponent get() = components.getValue("Table")
  val tabs: BoundUiKitComponent get() = components.getValue("Tabs")
  val textarea: BoundUiKitComponent get() = components.getValue("Textarea")
  val toast: BoundUiKitComponent get() = components.getValue("Toast")
}

/**
 * Factory binding all 13 shared kit primitives (`@molecule/app-react-ui-kit-components`)
 * to [hosts] and [classMap].
 */
fun createUiKit(
  hosts: UiKitHostContract,
  classMap: UIClassMap = createEchoClassMap(),
): BoundUiKit {
  val bound = linkedMapOf<String, BoundUiKitComponent>()
  for (spec in UI_KIT_SHARED_COMPONENTS) {
    val slotKey = spec.name.replaceFirstChar { it.lowercase() }
    bound[spec.name] =
      BoundUiKitComponent(
        spec = spec,
        hostPlatform = hosts.platform,
        render = { props ->
          val baseClass = classMap.resolve(slotKey, props).ifEmpty { slotKey }
          val attrs = linkedMapOf<String, String>()
          attrs["data-platform"] = hosts.platform
          attrs["data-component"] = spec.name
          val children = mutableListOf<UiKitRenderedNode>()
          when (spec.name) {
            "Accordion" -> {
              val expanded = props["expanded"] == true
              attrs["aria-expanded"] = expanded.toString()
              attrs["data-icon"] = hosts.renderIcon("chevron-down", null)
              if (expanded || !hosts.hideCollapsedPanels) {
                children +=
                  UiKitRenderedNode(
                    component = "AccordionPanel",
                    tag = hosts.boxTag,
                    className = "$baseClass-panel",
                    attributes = mapOf("hidden" to (!expanded).toString()),
                    text = props["content"]?.toString(),
                  )
              }
            }
            "Alert" -> {
              attrs["role"] = if (props["assertive"] == true) "alert" else "status"
              attrs["data-icon"] = hosts.renderIcon(props["icon"]?.toString() ?: "info", null)
            }
            "Toast" -> {
              attrs["role"] = if (props["assertive"] == true) "alert" else "status"
              attrs["data-animate-exit"] = hosts.animateToastExit.toString()
              attrs["data-icon"] = hosts.renderIcon(props["icon"]?.toString() ?: "info", null)
            }
            "Switch" -> {
              attrs["role"] = "switch"
              attrs["aria-checked"] = (props["checked"] == true).toString()
            }
            "Checkbox" -> {
              attrs["role"] = "checkbox"
              attrs["aria-checked"] = (props["checked"] == true).toString()
            }
            "Spinner" -> {
              attrs["role"] = "status"
              attrs["data-svg"] = moleculeSpinnerMarkSvg()
            }
            "Pagination" -> {
              attrs["aria-label"] = "Pagination"
              attrs["data-prev-icon"] = hosts.renderIcon("chevron-left", null)
              attrs["data-next-icon"] = hosts.renderIcon("chevron-right", null)
            }
            else -> {
              if (spec.usesIcon) {
                attrs["data-icon"] = hosts.renderIcon("chevron-down", null)
              }
            }
          }
          val rootTag =
            when (spec.name) {
              "Switch" -> hosts.pressableTag
              "Checkbox", "Textarea", "Select" -> hosts.fieldTag
              else -> hosts.boxTag
            }
          UiKitRenderedNode(
            component = spec.name,
            tag = rootTag,
            className = baseClass,
            attributes = attrs,
            children = children,
            text = props["label"]?.toString() ?: props["title"]?.toString() ?: props["text"]?.toString(),
          )
        },
      )
  }
  return BoundUiKit(hosts = hosts, components = bound)
}
