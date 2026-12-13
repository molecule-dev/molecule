@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.time.Clock
import kotlin.time.Instant

// ============================================================================
// Panel Tree, Splits, Resize Bounds & Collapse/Restore
// ============================================================================

const val MIN_PANEL_PERCENT = 10.0
const val MAX_PANEL_PERCENT = 80.0

sealed interface IdePanelTreeNode {
  data class Leaf(
    val panelId: String,
    val sizePercent: Double = 50.0,
    val collapsed: Boolean = false,
  ) : IdePanelTreeNode

  data class Split(
    val id: String,
    val direction: IdeSplitDirection,
    val children: List<IdePanelTreeNode>,
    val ratios: List<Double>,
  ) : IdePanelTreeNode
}

fun flattenPanelTree(node: IdePanelTreeNode): List<String> =
  when (node) {
    is IdePanelTreeNode.Leaf -> listOf(node.panelId)
    is IdePanelTreeNode.Split -> node.children.flatMap { flattenPanelTree(it) }
  }

fun findPanelNode(
  node: IdePanelTreeNode,
  panelId: String,
): IdePanelTreeNode.Leaf? =
  when (node) {
    is IdePanelTreeNode.Leaf -> if (node.panelId == panelId) node else null
    is IdePanelTreeNode.Split -> node.children.firstNotNullOfOrNull { findPanelNode(it, panelId) }
  }

fun splitPanelTree(
  root: IdePanelTreeNode,
  targetPanelId: String,
  newPanelId: String,
  direction: IdeSplitDirection,
  splitId: String = "split-$targetPanelId-$newPanelId",
  ratio: Double = 0.5,
): IdePanelTreeNode {
  val clamped = ratio.coerceIn(0.1, 0.9)
  return when (root) {
    is IdePanelTreeNode.Leaf ->
      if (root.panelId == targetPanelId) {
        IdePanelTreeNode.Split(
          id = splitId,
          direction = direction,
          children = listOf(root, IdePanelTreeNode.Leaf(newPanelId)),
          ratios = listOf(clamped, 1.0 - clamped),
        )
      } else {
        root
      }
    is IdePanelTreeNode.Split ->
      root.copy(
        children =
          root.children.map { child ->
            splitPanelTree(child, targetPanelId, newPanelId, direction, splitId, clamped)
          },
      )
  }
}

fun removePanelFromTree(
  root: IdePanelTreeNode,
  panelId: String,
): IdePanelTreeNode? =
  when (root) {
    is IdePanelTreeNode.Leaf -> if (root.panelId == panelId) null else root
    is IdePanelTreeNode.Split -> {
      val keptPairs =
        root.children.mapIndexedNotNull { idx, child ->
          val updated = removePanelFromTree(child, panelId) ?: return@mapIndexedNotNull null
          updated to (root.ratios.getOrNull(idx) ?: (1.0 / root.children.size))
        }
      when (keptPairs.size) {
        0 -> null
        1 -> keptPairs.single().first
        else -> {
          val total = keptPairs.sumOf { it.second }.takeIf { it > 0.0 } ?: keptPairs.size.toDouble()
          root.copy(
            children = keptPairs.map { it.first },
            ratios = keptPairs.map { it.second / total },
          )
        }
      }
    }
  }

fun resizeSplitRatios(
  ratios: List<Double>,
  dividerIndex: Int,
  deltaRatio: Double,
  minRatio: Double = 0.1,
): List<Double> {
  if (dividerIndex < 0 || dividerIndex >= ratios.lastIndex) return ratios
  val a = ratios[dividerIndex]
  val b = ratios[dividerIndex + 1]
  val combined = a + b
  val effectiveMin = min(minRatio, combined / 2.0)
  val nextA = (a + deltaRatio).coerceIn(effectiveMin, combined - effectiveMin)
  val nextB = combined - nextA
  return ratios.toMutableList().apply {
    set(dividerIndex, nextA)
    set(dividerIndex + 1, nextB)
  }
}

fun clampPanelSize(
  currentSize: Double,
  deltaPx: Double,
  containerWidth: Double,
  min: Double = MIN_PANEL_PERCENT,
  max: Double = MAX_PANEL_PERCENT,
): Double {
  val width = if (containerWidth > 0.0) containerWidth else 1.0
  val percentDelta = (deltaPx / width) * 100.0
  return max(min, min(max, currentSize + percentDelta))
}

fun livePanelSize(
  layout: IdeLayout,
  panelConfigs: List<IdePanel>,
  index: Int,
): Double {
  val equal = floor(100.0 / max(panelConfigs.size, 1))
  val config = panelConfigs.getOrNull(index) ?: return equal
  val group = layout.sizes[config.position]
  if (group != null) {
    var idxInGroup = 0
    for (i in 0 until index) {
      if (panelConfigs[i].position == config.position) idxInGroup++
    }
    val size = group.getOrNull(idxInGroup)
    if (size != null && size.isFinite()) return size
  }
  return config.defaultSize ?: equal
}

data class IdePanelCollapseState(
  val collapsedPanels: Set<String> = emptySet(),
  val restoredSizes: Map<String, Double> = emptyMap(),
)

fun collapseIdePanel(
  collapseState: IdePanelCollapseState,
  layout: IdeLayout,
  panelId: String,
): Pair<IdePanelCollapseState, IdeLayout> {
  val idx = layout.panels.indexOfFirst { it.id == panelId }
  if (idx < 0 || panelId in collapseState.collapsedPanels) return collapseState to layout
  val panel = layout.panels[idx]
  if (!panel.collapsible) return collapseState to layout
  val currentSize = livePanelSize(layout, layout.panels, idx)
  val nextCollapse =
    collapseState.copy(
      collapsedPanels = collapseState.collapsedPanels + panelId,
      restoredSizes = collapseState.restoredSizes + (panelId to currentSize),
    )
  return nextCollapse to layout
}

fun restoreIdePanel(
  collapseState: IdePanelCollapseState,
  layout: IdeLayout,
  panelId: String,
): Pair<IdePanelCollapseState, IdeLayout> {
  if (panelId !in collapseState.collapsedPanels) return collapseState to layout
  val panel = layout.panels.firstOrNull { it.id == panelId }
  val restored = collapseState.restoredSizes[panelId]
  val nextLayout =
    if (panel != null && restored != null) {
      val positionPanels = layout.panels.filter { it.position == panel.position }
      val panelIndex = positionPanels.indexOfFirst { it.id == panelId }
      if (panelIndex >= 0) {
        val sizes = layout.sizes.toMutableMap()
        val group = sizes[panel.position].orEmpty().toMutableList()
        while (group.size <= panelIndex) {
          group.add(positionPanels[group.size].defaultSize ?: 0.0)
        }
        group[panelIndex] = restored
        sizes[panel.position] = group.toList()
        layout.copy(sizes = sizes.toMap())
      } else {
        layout
      }
    } else {
      layout
    }
  val nextCollapse =
    collapseState.copy(
      collapsedPanels = collapseState.collapsedPanels - panelId,
      restoredSizes = collapseState.restoredSizes - panelId,
    )
  return nextCollapse to nextLayout
}

fun toggleIdePanelCollapse(
  collapseState: IdePanelCollapseState,
  layout: IdeLayout,
  panelId: String,
): Pair<IdePanelCollapseState, IdeLayout> =
  if (panelId in collapseState.collapsedPanels) {
    restoreIdePanel(collapseState, layout, panelId)
  } else {
    collapseIdePanel(collapseState, layout, panelId)
  }

// ============================================================================
// Tab Reordering, Pinning, Closing
// ============================================================================

data class IdeTabStripState(
  val tabs: List<IdeTab> = emptyList(),
  val activeTabId: String? = null,
)

private fun normalizePinnedOrder(tabs: List<IdeTab>): List<IdeTab> = tabs.filter { it.isPinned } + tabs.filterNot { it.isPinned }

fun openIdeTab(
  state: IdeTabStripState,
  tab: IdeTab,
): IdeTabStripState {
  val existing = state.tabs.indexOfFirst { it.id == tab.id }
  val updated =
    if (existing >= 0) {
      state.tabs.toMutableList().apply { set(existing, tab) }
    } else {
      val base =
        if (tab.isPreview) {
          state.tabs.filterNot { it.isPreview && !it.isDirty && !it.isPinned }
        } else {
          state.tabs
        }
      base + tab
    }
  return IdeTabStripState(tabs = normalizePinnedOrder(updated), activeTabId = tab.id)
}

fun closeIdeTab(
  state: IdeTabStripState,
  tabId: String,
  forcePinned: Boolean = false,
): IdeTabStripState {
  val index = state.tabs.indexOfFirst { it.id == tabId }
  if (index < 0) return state
  val target = state.tabs[index]
  if (target.isPinned && !forcePinned) return state
  val nextTabs = state.tabs.filterNot { it.id == tabId }
  val nextActive =
    if (state.activeTabId == tabId) {
      nextTabs.getOrNull(index)?.id ?: nextTabs.lastOrNull()?.id
    } else {
      state.activeTabId
    }
  return IdeTabStripState(tabs = nextTabs, activeTabId = nextActive)
}

fun closeOtherIdeTabs(
  state: IdeTabStripState,
  keepTabId: String,
): IdeTabStripState {
  if (state.tabs.none { it.id == keepTabId }) return state
  val nextTabs = state.tabs.filter { it.id == keepTabId || it.isPinned }
  val nextActive = if (state.activeTabId in nextTabs.map { it.id }) state.activeTabId else keepTabId
  return IdeTabStripState(tabs = nextTabs, activeTabId = nextActive)
}

fun closeIdeTabsToRight(
  state: IdeTabStripState,
  tabId: String,
): IdeTabStripState {
  val index = state.tabs.indexOfFirst { it.id == tabId }
  if (index < 0) return state
  val nextTabs =
    state.tabs.filterIndexed { i, tab ->
      i <= index || tab.isPinned
    }
  val nextActive = if (state.activeTabId in nextTabs.map { it.id }) state.activeTabId else tabId
  return IdeTabStripState(tabs = nextTabs, activeTabId = nextActive)
}

fun pinIdeTab(
  state: IdeTabStripState,
  tabId: String,
): IdeTabStripState {
  if (state.tabs.none { it.id == tabId }) return state
  val updated =
    state.tabs.map { tab ->
      if (tab.id == tabId) tab.copy(isPinned = true, isPreview = false) else tab
    }
  return state.copy(tabs = normalizePinnedOrder(updated))
}

fun unpinIdeTab(
  state: IdeTabStripState,
  tabId: String,
): IdeTabStripState {
  if (state.tabs.none { it.id == tabId }) return state
  val updated =
    state.tabs.map { tab ->
      if (tab.id == tabId) tab.copy(isPinned = false) else tab
    }
  return state.copy(tabs = normalizePinnedOrder(updated))
}

fun reorderIdeTab(
  state: IdeTabStripState,
  fromIndex: Int,
  toIndex: Int,
): IdeTabStripState {
  if (fromIndex !in state.tabs.indices || toIndex !in state.tabs.indices || fromIndex == toIndex) {
    return state
  }
  val mutable = state.tabs.toMutableList()
  val item = mutable.removeAt(fromIndex)
  mutable.add(toIndex, item)
  return state.copy(tabs = normalizePinnedOrder(mutable))
}

// ============================================================================
// Layout Serialization / Deserialization & Panel Persistence
// ============================================================================

data class IdePanelSnapshot(
  val layout: IdeLayout,
  val tree: IdePanelTreeNode? = null,
  val collapsedPanels: Set<String> = emptySet(),
  val restoredSizes: Map<String, Double> = emptyMap(),
  val tabs: List<IdeTab> = emptyList(),
  val activeTabId: String? = null,
)

fun serializeIdePanelTree(node: IdePanelTreeNode): JsonObject =
  when (node) {
    is IdePanelTreeNode.Leaf ->
      buildJsonObject {
        put("kind", "leaf")
        put("panelId", node.panelId)
        put("sizePercent", node.sizePercent)
        put("collapsed", node.collapsed)
      }
    is IdePanelTreeNode.Split ->
      buildJsonObject {
        put("kind", "split")
        put("id", node.id)
        put("direction", node.direction.wire)
        put(
          "children",
          buildJsonArray {
            for (child in node.children) add(serializeIdePanelTree(child))
          },
        )
        put(
          "ratios",
          buildJsonArray {
            for (r in node.ratios) add(JsonPrimitive(r))
          },
        )
      }
  }

fun deserializeIdePanelTree(obj: JsonObject): IdePanelTreeNode? {
  return when (obj["kind"]?.jsonPrimitive?.contentOrNull) {
    "leaf" -> {
      val panelId = obj["panelId"]?.jsonPrimitive?.contentOrNull ?: return null
      IdePanelTreeNode.Leaf(
        panelId = panelId,
        sizePercent = obj["sizePercent"]?.jsonPrimitive?.doubleOrNull ?: 50.0,
        collapsed = obj["collapsed"]?.jsonPrimitive?.booleanOrNull ?: false,
      )
    }
    "split" -> {
      val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return null
      val dir =
        IdeSplitDirection.fromWire(obj["direction"]?.jsonPrimitive?.contentOrNull) ?: return null
      val children =
        obj["children"]
          ?.let { runCatching { it.jsonArray }.getOrNull() }
          ?.mapNotNull { elem ->
            runCatching { elem.jsonObject }.getOrNull()?.let { deserializeIdePanelTree(it) }
          }.orEmpty()
      if (children.isEmpty()) return null
      val ratios =
        obj["ratios"]
          ?.let { runCatching { it.jsonArray }.getOrNull() }
          ?.mapNotNull { it.jsonPrimitive.doubleOrNull }
          .orEmpty()
      val resolvedRatios =
        if (ratios.size == children.size) ratios else List(children.size) { 1.0 / children.size }
      IdePanelTreeNode.Split(id = id, direction = dir, children = children, ratios = resolvedRatios)
    }
    else -> null
  }
}

fun serializeIdePanelLayout(snapshot: IdePanelSnapshot): String =
  buildJsonObject {
    put("layout", ideLayoutToJson(snapshot.layout))
    snapshot.tree?.let { put("tree", serializeIdePanelTree(it)) }
    put(
      "collapsedPanels",
      buildJsonArray {
        for (id in snapshot.collapsedPanels) add(JsonPrimitive(id))
      },
    )
    put(
      "restoredSizes",
      buildJsonObject {
        for ((k, v) in snapshot.restoredSizes) put(k, v)
      },
    )
    put(
      "tabs",
      buildJsonArray {
        for (tab in snapshot.tabs) {
          add(
            buildJsonObject {
              put("id", tab.id)
              put("title", tab.title)
              put("panelId", tab.panelId)
              tab.filePath?.let { put("filePath", it) }
              put("isDirty", tab.isDirty)
              put("isPinned", tab.isPinned)
              put("isPreview", tab.isPreview)
            },
          )
        }
      },
    )
    snapshot.activeTabId?.let { put("activeTabId", it) }
  }.toString()

fun deserializeIdePanelLayout(raw: String): IdePanelSnapshot? =
  runCatching {
    val root = Json.parseToJsonElement(raw).jsonObject
    val layoutObj = root["layout"]?.jsonObject ?: return null
    val layout = ideLayoutFromJson(layoutObj) ?: return null
    val tree = root["tree"]?.let { runCatching { it.jsonObject }.getOrNull() }?.let { deserializeIdePanelTree(it) }
    val collapsed =
      root["collapsedPanels"]
        ?.let { runCatching { it.jsonArray }.getOrNull() }
        ?.mapNotNull { it.jsonPrimitive.contentOrNull }
        ?.toSet()
        .orEmpty()
    val restored =
      root["restoredSizes"]
        ?.let { runCatching { it.jsonObject }.getOrNull() }
        ?.mapNotNull { (k, v) -> v.jsonPrimitive.doubleOrNull?.let { k to it } }
        ?.toMap()
        .orEmpty()
    val tabs =
      root["tabs"]
        ?.let { runCatching { it.jsonArray }.getOrNull() }
        ?.mapNotNull { elem ->
          val t = runCatching { elem.jsonObject }.getOrNull() ?: return@mapNotNull null
          val id = t["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
          val title = t["title"]?.jsonPrimitive?.contentOrNull ?: id
          IdeTab(
            id = id,
            title = title,
            panelId = t["panelId"]?.jsonPrimitive?.contentOrNull ?: IdePanelIds.EDITOR,
            filePath = t["filePath"]?.jsonPrimitive?.contentOrNull,
            isDirty = t["isDirty"]?.jsonPrimitive?.booleanOrNull ?: false,
            isPinned = t["isPinned"]?.jsonPrimitive?.booleanOrNull ?: false,
            isPreview = t["isPreview"]?.jsonPrimitive?.booleanOrNull ?: false,
          )
        }.orEmpty()
    val activeTabId = root["activeTabId"]?.jsonPrimitive?.contentOrNull
    IdePanelSnapshot(
      layout = layout,
      tree = tree,
      collapsedPanels = collapsed,
      restoredSizes = restored,
      tabs = tabs,
      activeTabId = activeTabId,
    )
  }.getOrNull()

class IdePanelPersistence(
  private val storage: IdeStorageAdapter,
  private val key: String = DEFAULT_IDE_STORAGE_KEY,
) {
  fun save(snapshot: IdePanelSnapshot): Boolean =
    runCatching {
      storage.setItem(key, serializeIdePanelLayout(snapshot))
      true
    }.getOrDefault(false)

  fun load(): IdePanelSnapshot? =
    runCatching {
      val raw = storage.getItem(key) ?: return null
      deserializeIdePanelLayout(raw)
    }.getOrNull()

  fun clear() {
    runCatching { storage.removeItem(key) }
  }
}

// ============================================================================
// Device Cycle Utilities
// ============================================================================

val DEVICE_FRAMES: List<DeviceFrame> =
  listOf(DeviceFrame.None, DeviceFrame.Desktop, DeviceFrame.Tablet, DeviceFrame.Mobile)

data class DeviceMeta(
  val icon: String,
  val labelKey: String,
  val label: String,
)

val DEVICE_META: Map<DeviceFrame, DeviceMeta> =
  mapOf(
    DeviceFrame.None to DeviceMeta("browser", "ide.device.responsive", "Responsive"),
    DeviceFrame.Desktop to DeviceMeta("device-desktop", "ide.device.desktop", "Desktop"),
    DeviceFrame.Tablet to DeviceMeta("device-tablet", "ide.device.tablet", "Tablet"),
    DeviceFrame.Mobile to DeviceMeta("device-mobile", "ide.device.mobile", "Mobile"),
  )

data class DeviceDimensions(
  val width: String,
  val height: String?,
  val rotatable: Boolean,
)

val DEVICE_DIMENSIONS: Map<DeviceFrame, DeviceDimensions> =
  mapOf(
    DeviceFrame.None to DeviceDimensions("100%", null, false),
    DeviceFrame.Desktop to DeviceDimensions("100%", null, false),
    DeviceFrame.Tablet to DeviceDimensions("768px", "1024px", true),
    DeviceFrame.Mobile to DeviceDimensions("375px", "667px", true),
  )

data class ResolvedDeviceSize(
  val width: String,
  val height: String,
)

fun isDeviceRotatable(device: DeviceFrame): Boolean = DEVICE_DIMENSIONS.getValue(device).rotatable

fun resolveDeviceSize(
  device: DeviceFrame,
  orientation: PreviewOrientation,
): ResolvedDeviceSize {
  val dims = DEVICE_DIMENSIONS.getValue(device)
  val height = dims.height
  if (!dims.rotatable || height == null) {
    return ResolvedDeviceSize(width = dims.width, height = "100%")
  }
  return if (orientation == PreviewOrientation.Landscape) {
    ResolvedDeviceSize(width = height, height = dims.width)
  } else {
    ResolvedDeviceSize(width = dims.width, height = height)
  }
}

fun deviceIconName(device: DeviceFrame): String = DEVICE_META.getValue(device).icon

// ============================================================================
// Custom Event Cards Registry
// ============================================================================

enum class ChatEventCardTone(
  val wire: String,
) {
  Info("info"),
  Gold("gold"),
  Upgrade("upgrade"),
  Success("success"),
  Signup("signup"),
}

data class ChatEventCardAction(
  val label: String,
  val href: String? = null,
  val onClick: (() -> Unit)? = null,
  val code: Boolean = false,
  val color: Tone? = null,
)

sealed interface ChatEventCardSegment {
  data class Text(
    val text: String,
  ) : ChatEventCardSegment

  data class Code(
    val code: String,
  ) : ChatEventCardSegment

  data class Action(
    val action: ChatEventCardAction,
  ) : ChatEventCardSegment
}

data class ChatEventCard(
  val text: String,
  val actions: List<ChatEventCardAction> = emptyList(),
  val content: List<ChatEventCardSegment>? = null,
  val emphasized: Boolean = false,
  val tone: ChatEventCardTone? = null,
  val icon: String? = null,
  val coversLimitType: String? = null,
  val critical: Boolean = false,
)

typealias ChatEventCardFactory = (Map<String, JsonElement>?) -> ChatEventCard?

private val customEventCardFactories = mutableMapOf<String, ChatEventCardFactory>()

fun registerCustomEventCard(
  name: String,
  factory: ChatEventCardFactory,
) {
  customEventCardFactories[name] = factory
}

fun getCustomEventCardFactory(name: String): ChatEventCardFactory? = customEventCardFactories[name]

fun clearCustomEventCards() {
  customEventCardFactories.clear()
}

// ============================================================================
// Slash Command & Settings Metadata (Single Source of Truth)
// ============================================================================

enum class IdeCommandCategoryKey(
  val wire: String,
  val label: String,
) {
  Context("context", "Context"),
  Code("code", "Code"),
  Collaborate("collaborate", "Collaborate"),
  Model("model", "Model"),
  Settings("settings", "Settings"),
  Support("support", "Support"),
}

val IDE_COMMAND_CATEGORIES: List<IdeCommandCategoryKey> = IdeCommandCategoryKey.entries

data class IdeCommandDef(
  val id: String,
  val label: String,
  val description: String,
  val category: IdeCommandCategoryKey,
  val usage: String? = null,
  val aliases: List<String> = emptyList(),
  val sideChannel: Boolean = false,
  val viewerSafe: Boolean = false,
)

val IDE_COMMANDS: List<IdeCommandDef> =
  listOf(
    IdeCommandDef("clear", "/clear", "Clear conversation", IdeCommandCategoryKey.Context),
    IdeCommandDef("compact", "/compact", "Compress context to free space", IdeCommandCategoryKey.Context),
    IdeCommandDef(
      "cost",
      "/cost",
      "Show token usage & share of the project's AI allowance",
      IdeCommandCategoryKey.Context,
      viewerSafe = true,
    ),
    IdeCommandDef("skills", "/skills", "Browse & load project skills", IdeCommandCategoryKey.Context, usage = "/skills [query]"),
    IdeCommandDef("commit", "/commit", "Commit current changes", IdeCommandCategoryKey.Code),
    IdeCommandDef(
      "explain",
      "/explain",
      "Explain code (e.g. /explain @file)",
      IdeCommandCategoryKey.Code,
      usage = "/explain [@file | topic]",
    ),
    IdeCommandDef("lint", "/lint", "Run linter and fix issues", IdeCommandCategoryKey.Code, usage = "/lint [path]"),
    IdeCommandDef(
      "test",
      "/test",
      "List and run the project's tests",
      IdeCommandCategoryKey.Code,
      usage = "/test [query | all]",
      aliases = listOf("tests"),
      viewerSafe = true,
    ),
    IdeCommandDef("undo", "/undo", "Revert last AI turn's file changes", IdeCommandCategoryKey.Code),
    IdeCommandDef(
      "scripts",
      "/scripts",
      "Browse & run saved scripts and built-in actions",
      IdeCommandCategoryKey.Code,
      usage = "/scripts [query]",
    ),
    IdeCommandDef(
      "run",
      "/run",
      "Run a saved script or built-in by name",
      IdeCommandCategoryKey.Code,
      usage = "/run <name> [--option value]",
    ),
    IdeCommandDef(
      "autocommit",
      "/autocommit",
      "Auto-commit N seconds after the last file change (0 cancels)",
      IdeCommandCategoryKey.Code,
      usage = "/autocommit <seconds>",
    ),
    IdeCommandDef("autofix", "/autofix", "Toggle auto-fix after AI file changes", IdeCommandCategoryKey.Code),
    IdeCommandDef(
      "autoapprove",
      "/autoapprove",
      "Toggle auto-approving destructive commands (skip the Proceed confirm)",
      IdeCommandCategoryKey.Code,
    ),
    IdeCommandDef(
      "share",
      "/share",
      "Create a public share link for this project",
      IdeCommandCategoryKey.Collaborate,
      usage = "/share [viewer | commenter | editor | owner]",
    ),
    IdeCommandDef(
      "model",
      "/model",
      "Switch the model for any mode (plan, execute, commit messages, compaction)",
      IdeCommandCategoryKey.Model,
      usage = "/model [name | --plan | --execute | --commit | --compact]",
    ),
    IdeCommandDef("plan", "/plan", "Toggle plan/execute mode", IdeCommandCategoryKey.Model),
    IdeCommandDef("maxloops", "/maxloops", "Set max tool iterations", IdeCommandCategoryKey.Model, usage = "/maxloops <n>"),
    IdeCommandDef(
      "effort",
      "/effort",
      "Pick reasoning effort per mode from the model's own levels",
      IdeCommandCategoryKey.Model,
      usage = "/effort [--plan|--execute] [level]",
    ),
    IdeCommandDef(
      "settings",
      "/settings",
      "View & change {{agentName}}'s settings",
      IdeCommandCategoryKey.Settings,
      viewerSafe = true,
    ),
    IdeCommandDef("sounds", "/sounds", "Notification sounds", IdeCommandCategoryKey.Settings, viewerSafe = true),
    IdeCommandDef(
      "timestamps",
      "/timestamps",
      "Show or hide the time on chat messages and events",
      IdeCommandCategoryKey.Settings,
      usage = "/timestamps [on | off]",
      viewerSafe = true,
    ),
    IdeCommandDef(
      "mic",
      "/mic",
      "Choose the dictation engine (on-device / browser native)",
      IdeCommandCategoryKey.Settings,
      viewerSafe = true,
    ),
    IdeCommandDef(
      "dictate",
      "/dictate",
      "Choose the dictation engine (alias for /mic)",
      IdeCommandCategoryKey.Settings,
      viewerSafe = true,
    ),
    IdeCommandDef("help", "/help", "Workflow guide & tips", IdeCommandCategoryKey.Support, viewerSafe = true),
    IdeCommandDef(
      "report",
      "/report",
      "Report a bug or send feedback",
      IdeCommandCategoryKey.Support,
      usage = "/report [title]",
      viewerSafe = true,
    ),
    IdeCommandDef(
      "bug",
      "/bug",
      "Report a bug (alias for /report)",
      IdeCommandCategoryKey.Support,
      usage = "/bug [title]",
      viewerSafe = true,
    ),
    IdeCommandDef("version", "/version", "Show the app version", IdeCommandCategoryKey.Support, viewerSafe = true),
  )

private val REGISTRY_COMMAND_ID_SET: Set<String> = IDE_COMMANDS.map { it.id }.toSet()

data class IdeCommandGroup(
  val category: IdeCommandCategoryKey,
  val commands: List<IdeCommandDef>,
)

fun groupIdeCommandsByCategory(
  commands: List<IdeCommandDef> = IDE_COMMANDS,
  categories: List<IdeCommandCategoryKey> = IDE_COMMAND_CATEGORIES,
): List<IdeCommandGroup> =
  categories.mapNotNull { category ->
    val inCategory = commands.filter { it.category == category }
    if (inCategory.isEmpty()) null else IdeCommandGroup(category, inCategory)
  }

private val SLASH_TOKEN_REGEX = Regex("^/(\\S+)(?:\\s|$)")

fun matchesSideChannelCommand(
  defs: List<IdeCommandDef>?,
  text: String,
): Boolean {
  val token =
    SLASH_TOKEN_REGEX
      .find(text.trim())
      ?.groupValues
      ?.getOrNull(1)
      ?.lowercase() ?: return false
  return defs?.any { c ->
    c.sideChannel && (c.id.lowercase() == token || c.aliases.any { it.lowercase() == token })
  } == true
}

fun isRegistryCommandId(id: String): Boolean = id in REGISTRY_COMMAND_ID_SET

enum class IdeSettingKey(
  val wire: String,
) {
  Model("model"),
  PlanModel("planModel"),
  ExecuteModel("executeModel"),
  CommitModel("commitModel"),
  CompactModel("compactModel"),
  Mode("mode"),
  Effort("effort"),
  MaxLoops("maxLoops"),
  AutoFix("autoFix"),
  AutoCommit("autoCommit"),
  Hooks("hooks"),
  AutoApproveCommands("autoApproveCommands"),
  Sounds("sounds"),
  Timestamps("timestamps"),
}

data class IdeSettingMeta(
  val id: IdeSettingKey,
  val label: String,
  val description: String,
  val editCommand: String? = null,
  val editInput: String? = null,
)

val IDE_SETTINGS: List<IdeSettingMeta> =
  listOf(
    IdeSettingMeta(IdeSettingKey.Model, "Default model", "The model {{agentName}} uses when a mode-specific model isn't set.", "model"),
    IdeSettingMeta(
      IdeSettingKey.PlanModel,
      "Plan-mode model",
      "The model used in plan mode. Falls back to the default model when unset.",
      "model",
      "/model --plan",
    ),
    IdeSettingMeta(
      IdeSettingKey.ExecuteModel,
      "Execute-mode model",
      "The model used in execute mode. Falls back to the default model when unset.",
      "model",
      "/model --execute",
    ),
    IdeSettingMeta(
      IdeSettingKey.CommitModel,
      "Commit-message model",
      "The model that writes commit messages. Falls back to a fast default when unset.",
      "model",
      "/model --commit",
    ),
    IdeSettingMeta(
      IdeSettingKey.CompactModel,
      "Compaction model",
      "The model that summarizes older messages when the conversation nears its context limit.",
      "model",
      "/model --compact",
    ),
    IdeSettingMeta(
      IdeSettingKey.Mode,
      "Mode",
      "Plan mode researches and proposes without editing files; execute mode writes code.",
      "plan",
    ),
    IdeSettingMeta(
      IdeSettingKey.Effort,
      "Reasoning effort",
      "How hard {{agentName}} thinks, set per mode using each mode's model-native levels.",
      "effort",
    ),
    IdeSettingMeta(
      IdeSettingKey.MaxLoops,
      "Max tool iterations",
      "Upper bound on the tool calls {{agentName}} runs in one turn.",
      "maxloops",
    ),
    IdeSettingMeta(IdeSettingKey.AutoFix, "Auto-fix", "After AI edits, re-run type-check and lint and feed errors back.", "autofix"),
    IdeSettingMeta(
      IdeSettingKey.AutoCommit,
      "Auto-commit",
      "Automatically commit your work a set number of seconds after the last file change.",
      "autocommit",
    ),
    IdeSettingMeta(IdeSettingKey.Hooks, "Hooks", "Shell commands that run before tool actions and can gate them."),
    IdeSettingMeta(
      IdeSettingKey.AutoApproveCommands,
      "Auto-approve commands",
      "Skip confirmation before bulk/destructive commands.",
      "autoapprove",
    ),
    IdeSettingMeta(
      IdeSettingKey.Sounds,
      "Notification sounds",
      "Per-event notification sounds for responses, errors, and file changes.",
      "sounds",
    ),
    IdeSettingMeta(IdeSettingKey.Timestamps, "Timestamps", "Show the time on every chat message and event.", "timestamps"),
  )

// ============================================================================
// Keyboard Shortcut Utilities
// ============================================================================

data class IdeKeyEvent(
  val key: String,
  val ctrlKey: Boolean = false,
  val metaKey: Boolean = false,
  val altKey: Boolean = false,
  val shiftKey: Boolean = false,
  val targetTag: String? = null,
  val isContentEditable: Boolean = false,
  val inMonacoEditor: Boolean = false,
)

data class IdeKeyboardShortcut(
  val keys: String,
  val allowInInput: Boolean = false,
  val allowInEditor: Boolean = false,
  val label: String? = null,
  val handler: () -> Unit = {},
)

fun serializeShortcutEvent(
  event: IdeKeyEvent,
  isMac: Boolean = false,
): String {
  val parts = mutableListOf<String>()
  if (if (isMac) event.metaKey else event.ctrlKey) parts.add("mod")
  if (isMac && event.ctrlKey) parts.add("ctrl")
  if (event.altKey) parts.add("alt")
  if (event.shiftKey) parts.add("shift")
  parts.add(event.key.lowercase())
  return parts.joinToString("+")
}

fun normalizeShortcutKeys(keys: String): String =
  keys
    .lowercase()
    .split("+")
    .joinToString("+") { it.trim() }

fun isIdeInputFocused(event: IdeKeyEvent): Boolean {
  val tag = event.targetTag?.uppercase()
  if (tag == "INPUT" || tag == "TEXTAREA" || tag == "SELECT") return true
  return event.isContentEditable
}

fun isShortcutBlockedByFocus(
  shortcut: IdeKeyboardShortcut,
  event: IdeKeyEvent,
): Boolean {
  if (event.inMonacoEditor) return !shortcut.allowInEditor
  return !shortcut.allowInInput && isIdeInputFocused(event)
}

fun findIdeKeyboardShortcut(
  shortcuts: List<IdeKeyboardShortcut>,
  event: IdeKeyEvent,
  isMac: Boolean = false,
): IdeKeyboardShortcut? {
  val combo = serializeShortcutEvent(event, isMac)
  return shortcuts.firstOrNull { shortcut ->
    normalizeShortcutKeys(shortcut.keys) == combo && !isShortcutBlockedByFocus(shortcut, event)
  }
}

// ============================================================================
// Activity Utilities
// ============================================================================

enum class IdeActivityType(
  val wire: String,
  val icon: String,
  val label: String,
) {
  Email("email", "mail", "Email"),
  Sms("sms", "chat", "SMS"),
  Push("push", "bell", "Push"),
  Webhook("webhook", "link", "Webhooks"),
  Channel("channel", "hash", "Channel"),
  ;

  companion object {
    fun fromWire(value: String?): IdeActivityType = entries.firstOrNull { it.wire == value } ?: Webhook
  }
}

enum class IdeActivityStatus(
  val wire: String,
  val label: String,
) {
  Captured("captured", "Captured"),
  Sent("sent", "Sent"),
  Delivered("delivered", "Delivered"),
  Failed("failed", "Failed"),
  ;

  companion object {
    fun fromWire(value: String?): IdeActivityStatus = entries.firstOrNull { it.wire == value } ?: Captured
  }
}

data class IdeActivityStatusColors(
  val fg: String,
  val bg: String,
)

data class IdeActivity(
  val id: String,
  val type: IdeActivityType,
  val status: IdeActivityStatus,
  val timestamp: String,
  val recipient: String? = null,
  val summary: String? = null,
  val payload: JsonElement? = null,
  val result: JsonElement? = null,
)

val IDE_ACTIVITY_TYPES: List<IdeActivityType> = IdeActivityType.entries

fun activityIconName(type: IdeActivityType): String = type.icon

fun activityStatusColors(status: IdeActivityStatus): IdeActivityStatusColors =
  when (status) {
    IdeActivityStatus.Failed -> IdeActivityStatusColors("#f85149", "rgba(248,81,73,0.12)")
    IdeActivityStatus.Delivered -> IdeActivityStatusColors("#3fb950", "rgba(63,185,80,0.12)")
    IdeActivityStatus.Sent -> IdeActivityStatusColors("#4070e0", "rgba(64,112,224,0.12)")
    IdeActivityStatus.Captured -> IdeActivityStatusColors("#d4a017", "rgba(234,179,8,0.12)")
  }

fun activitySummaryLine(activity: IdeActivity): String {
  val base = activity.summary?.trim()?.takeIf { it.isNotEmpty() } ?: "${activity.type.label} captured"
  val recipient = activity.recipient?.trim()?.takeIf { it.isNotEmpty() }
  return if (recipient != null) "$base → $recipient" else base
}

fun activityFromEvent(
  id: String? = null,
  type: String? = null,
  status: String? = null,
  recipient: String? = null,
  summary: String? = null,
  timestamp: String? = null,
  nowMs: Long = Clock.System.now().toEpochMilliseconds(),
): IdeActivity =
  IdeActivity(
    id = id ?: nowMs.toString(),
    type = IdeActivityType.fromWire(type),
    status = IdeActivityStatus.fromWire(status),
    recipient = recipient,
    summary = summary,
    timestamp = timestamp ?: Instant.fromEpochMilliseconds(nowMs).toString(),
  )

fun filterActivitiesByType(
  activities: List<IdeActivity>,
  type: IdeActivityType?,
): List<IdeActivity> = if (type == null) activities else activities.filter { it.type == type }

// ============================================================================
// AutoCommit Reducer
// ============================================================================

const val DEFAULT_AUTO_COMMIT_SECONDS = 5
const val AUTO_COMMIT_COUNTDOWN_VISIBLE_SECONDS = 3

data class AutoCommitState(
  val intervalSeconds: Int,
  val remaining: Int?,
)

val AUTO_COMMIT_DISABLED = AutoCommitState(intervalSeconds = 0, remaining = null)

sealed interface AutoCommitAction {
  data class Set(
    val seconds: Int,
  ) : AutoCommitAction

  data class Hydrate(
    val seconds: Int,
  ) : AutoCommitAction

  data object Reset : AutoCommitAction

  data object Tick : AutoCommitAction

  data object Fired : AutoCommitAction
}

fun resolveAutoCommitSeconds(saved: Double?): Int {
  if (saved != null && saved.isFinite()) {
    return max(0, floor(saved).toInt())
  }
  return DEFAULT_AUTO_COMMIT_SECONDS
}

fun autoCommitReducer(
  state: AutoCommitState,
  action: AutoCommitAction,
): AutoCommitState =
  when (action) {
    is AutoCommitAction.Set ->
      if (action.seconds <= 0) AUTO_COMMIT_DISABLED else AutoCommitState(action.seconds, action.seconds)
    is AutoCommitAction.Hydrate ->
      if (action.seconds <= 0) AUTO_COMMIT_DISABLED else AutoCommitState(action.seconds, null)
    AutoCommitAction.Reset ->
      if (state.intervalSeconds <= 0) state else AutoCommitState(state.intervalSeconds, state.intervalSeconds)
    AutoCommitAction.Tick ->
      if (state.remaining == null || state.remaining == 0) {
        state
      } else {
        AutoCommitState(state.intervalSeconds, max(0, state.remaining - 1))
      }
    AutoCommitAction.Fired ->
      if (state.intervalSeconds <= 0) state else AutoCommitState(state.intervalSeconds, null)
  }

fun isAutoCommitCountdownVisible(state: AutoCommitState): Boolean =
  state.remaining != null && state.remaining <= AUTO_COMMIT_COUNTDOWN_VISIBLE_SECONDS

fun isAutoCommitEnabled(state: AutoCommitState): Boolean = state.intervalSeconds > 0

fun isAutoCommitArmed(state: AutoCommitState): Boolean = state.remaining != null

fun isAutoCommitDue(state: AutoCommitState): Boolean = state.remaining == 0

private val AUTO_COMMIT_CMD_REGEX = Regex("^/autocommit(?:\\s+(\\d+))?$", RegexOption.IGNORE_CASE)

data class ParsedAutoCommitCommand(
  val seconds: Int?,
)

fun parseAutoCommitCommand(input: String): ParsedAutoCommitCommand? {
  val match = AUTO_COMMIT_CMD_REGEX.matchEntire(input.trim()) ?: return null
  val raw = match.groupValues[1]
  return ParsedAutoCommitCommand(if (raw.isEmpty()) null else raw.toIntOrNull())
}

fun formatAutoCommitBadge(state: AutoCommitState): String = state.remaining?.let { "${it}s" } ?: ""

// ============================================================================
// Chat Report, Share, Timestamps, Avatar, Fuzzy Score & Tests Card
// ============================================================================

data class ReportFormState(
  val title: String = "",
  val description: String = "",
  val steps: String = "",
  val includeChat: Boolean = true,
)

data class ReportClientInfo(
  val appVersion: String? = null,
  val userAgent: String? = null,
  val platform: String? = null,
  val language: String? = null,
  val viewport: String? = null,
  val screen: String? = null,
  val theme: String? = null,
  val url: String? = null,
) {
  fun isEmpty(): Boolean =
    appVersion == null &&
      userAgent == null &&
      platform == null &&
      language == null &&
      viewport == null &&
      screen == null &&
      theme == null &&
      url == null
}

data class ReportPayload(
  val title: String,
  val description: String,
  val steps: String? = null,
  val includeChat: Boolean = true,
  val clientInfo: ReportClientInfo? = null,
)

data class ReportResult(
  val ok: Boolean,
  val url: String? = null,
  val id: String? = null,
)

data class ReportConfirmationMessage(
  val key: String,
  val defaultValue: String,
)

val EMPTY_REPORT_FORM = ReportFormState()

private val REPORT_CMD_REGEX = Regex("^/(?:report|bug)(?:\\s+(.*))?$", RegexOption.IGNORE_CASE)

fun parseReportCommand(input: String): String? {
  val match = REPORT_CMD_REGEX.matchEntire(input.trim()) ?: return null
  return match.groupValues[1].trim()
}

fun buildReportPayload(
  form: ReportFormState,
  clientInfo: ReportClientInfo? = null,
): ReportPayload =
  ReportPayload(
    title = form.title.trim(),
    description = form.description.trim(),
    steps = form.steps.trim().takeIf { it.isNotEmpty() },
    includeChat = form.includeChat,
    clientInfo = clientInfo?.takeUnless { it.isEmpty() },
  )

fun isReportFormValid(form: ReportFormState): Boolean = form.title.trim().isNotEmpty() && form.description.trim().isNotEmpty()

fun formatReportConfirmation(result: ReportResult): ReportConfirmationMessage =
  when {
    !result.ok ->
      ReportConfirmationMessage(
        key = "ide.chat.report.failed",
        defaultValue = "Could not submit your report. Please try again.",
      )
    !result.url.isNullOrEmpty() ->
      ReportConfirmationMessage(
        key = "ide.chat.report.submittedWithLink",
        defaultValue = "Thanks! Your report was submitted — track it on the linked issue.",
      )
    else ->
      ReportConfirmationMessage(
        key = "ide.chat.report.submitted",
        defaultValue = "Thanks! Your report was submitted to {{productName}}'s team.",
      )
  }

enum class IdeShareRole(
  val wire: String,
  val label: String,
) {
  Viewer("viewer", "Viewer — view only"),
  Commenter("commenter", "Commenter — view & comment"),
  Editor("editor", "Editor — view & edit"),
  Owner("owner", "Owner — full access"),
  ;

  companion object {
    fun fromWire(value: String): IdeShareRole? = entries.firstOrNull { it.wire == value }
  }
}

val IDE_SHARE_ROLES: List<IdeShareRole> = IdeShareRole.entries
val DEFAULT_SHARE_ROLE: IdeShareRole = IdeShareRole.Viewer

data class SharePayload(
  val role: IdeShareRole,
)

data class ShareLinkResult(
  val slug: String,
  val role: IdeShareRole,
  val id: String? = null,
  val url: String? = null,
  val expiresAt: String? = null,
  val revokedAt: String? = null,
  val createdAt: String? = null,
)

sealed interface ShareCommand {
  data class Create(
    val role: IdeShareRole,
  ) : ShareCommand

  data class Invalid(
    val arg: String,
  ) : ShareCommand
}

private val SHARE_CMD_REGEX = Regex("^/share(?:\\s+(.*))?$", RegexOption.IGNORE_CASE)

fun isShareRole(value: String): Boolean = IdeShareRole.fromWire(value) != null

fun parseShareCommand(input: String): ShareCommand? {
  val match = SHARE_CMD_REGEX.matchEntire(input.trim()) ?: return null
  val arg = match.groupValues[1].trim()
  if (arg.isEmpty()) return ShareCommand.Create(DEFAULT_SHARE_ROLE)
  val role = IdeShareRole.fromWire(arg.lowercase())
  return if (role != null) ShareCommand.Create(role) else ShareCommand.Invalid(arg)
}

fun buildSharePayload(role: IdeShareRole = DEFAULT_SHARE_ROLE): SharePayload = SharePayload(role)

fun buildShareUrl(
  result: ShareLinkResult,
  origin: String,
): String {
  if (!result.url.isNullOrEmpty()) return result.url
  val trimmed = origin.trimEnd('/')
  return "$trimmed/share/${result.slug}"
}

const val CHAT_TIMESTAMPS_STORAGE_KEY = "mol_chat_show_timestamps"
private const val MAX_EPOCH_MS = 8_640_000_000_000_000L

data class ChatTimestampSlot(
  val id: String,
  val epochMs: Long?,
  val alwaysShown: Boolean = false,
)

fun parseChatTimestampsVisible(raw: String?): Boolean = raw == "true"

private val TIMESTAMPS_CMD_REGEX = Regex("^/timestamps(?:\\s+(\\S+))?$", RegexOption.IGNORE_CASE)

sealed interface TimestampsCommand {
  data object Toggle : TimestampsCommand

  data class SetVisible(
    val visible: Boolean,
  ) : TimestampsCommand

  data class Invalid(
    val arg: String,
  ) : TimestampsCommand
}

fun parseTimestampsCommand(input: String): TimestampsCommand? {
  val match = TIMESTAMPS_CMD_REGEX.matchEntire(input.trim()) ?: return null
  val arg = match.groupValues[1].trim().lowercase()
  return when (arg) {
    "" -> TimestampsCommand.Toggle
    "on", "show" -> TimestampsCommand.SetVisible(true)
    "off", "hide" -> TimestampsCommand.SetVisible(false)
    else -> TimestampsCommand.Invalid(arg)
  }
}

fun planChatTimestamps(
  slots: List<ChatTimestampSlot>,
  visible: Boolean,
  labelFor: (Long) -> String = { ms -> (ms / 60_000L).toString() },
): Set<String> {
  val shown = linkedSetOf<String>()
  var lastLabel: String? = null
  for (slot in slots) {
    val ms = slot.epochMs
    if ((!visible && !slot.alwaysShown) || ms == null || abs(ms) > MAX_EPOCH_MS) {
      continue
    }
    val label = labelFor(ms)
    if (label == lastLabel && !slot.alwaysShown) continue
    shown.add(slot.id)
    lastLabel = label
  }
  return shown
}

const val MAX_AVATAR_SRC_LENGTH = 262_144
private val DATA_IMAGE_REGEX = Regex("^data:image/(?:png|jpe?g|gif|webp|svg\\+xml|avif);", RegexOption.IGNORE_CASE)
private val HTTP_AVATAR_REGEX = Regex("^https?://", RegexOption.IGNORE_CASE)

fun resolveUserAvatar(avatar: String?): String? {
  if (avatar == null) return null
  val src = avatar.trim()
  if (src.isEmpty() || src.length > MAX_AVATAR_SRC_LENGTH) return null
  if (!DATA_IMAGE_REGEX.containsMatchIn(src) && !HTTP_AVATAR_REGEX.containsMatchIn(src)) return null
  return src
}

fun hasRenderableAvatar(avatar: String?): Boolean = resolveUserAvatar(avatar) != null

fun ideFuzzyScore(
  query: String,
  label: String,
): Int {
  val q = query.lowercase()
  val l = label.lowercase()
  var qi = 0
  var score = 0
  var consecutive = 0
  var li = 0
  while (li < l.length && qi < q.length) {
    if (l[li] == q[qi]) {
      qi++
      consecutive++
      score += consecutive + if (li == 0) 5 else 0
    } else {
      consecutive = 0
    }
    li++
  }
  return if (qi == q.length) score else -1
}

enum class IdeTestKind(
  val wire: String,
) {
  E2e("e2e"),
  Unit("unit"),
}

enum class IdeTestStatus(
  val wire: String,
) {
  Passed("passed"),
  Failed("failed"),
  Skipped("skipped"),
}

enum class IdeTestRunOutcome(
  val wire: String,
) {
  Completed("completed"),
  Cancelled("cancelled"),
  Timeout("timeout"),
  Error("error"),
  SkippedByUser("skipped-by-user"),
}

data class IdeTestItem(
  val id: String,
  val kind: IdeTestKind,
  val workspace: String,
  val file: String,
  val workspaceLabel: String? = null,
)

data class IdeTestGroup(
  val kind: IdeTestKind,
  val workspace: String,
  val label: String?,
  val items: List<IdeTestItem>,
)

data class IdeTestResultEntry(
  val status: IdeTestStatus,
  val durationMs: Long? = null,
  val passed: Int = 0,
  val failed: Int = 0,
  val skipped: Int = 0,
  val output: String? = null,
)

sealed interface IdeTestRunEvent {
  data class Start(
    val runId: String,
    val ids: List<String>,
    val startedAtMs: Long,
  ) : IdeTestRunEvent

  data class Output(
    val id: String?,
    val line: String,
  ) : IdeTestRunEvent

  data class Result(
    val id: String,
    val entry: IdeTestResultEntry,
  ) : IdeTestRunEvent

  data class Done(
    val outcome: IdeTestRunOutcome,
    val durationMs: Long,
    val error: String? = null,
  ) : IdeTestRunEvent
}

const val MAX_TEST_OUTPUT_LINES = 400

data class IdeTestsRunState(
  val runId: String? = null,
  val running: Boolean = false,
  val queued: List<String> = emptyList(),
  val currentId: String? = null,
  val output: List<String> = emptyList(),
  val results: Map<String, IdeTestResultEntry> = emptyMap(),
  val outcome: IdeTestRunOutcome? = null,
  val error: String? = null,
  val startedAtMs: Long? = null,
  val durationMs: Long? = null,
)

val EMPTY_IDE_TESTS_RUN_STATE = IdeTestsRunState()

fun groupIdeTests(tests: List<IdeTestItem>): List<IdeTestGroup> {
  val groups = mutableListOf<IdeTestGroup>()
  val workspaceComparator =
    Comparator<String> { a, b ->
      when {
        a == b -> 0
        a == "." -> 1
        b == "." -> -1
        else -> a.compareTo(b)
      }
    }
  for (kind in listOf(IdeTestKind.E2e, IdeTestKind.Unit)) {
    val workspaces =
      tests
        .filter { it.kind == kind }
        .map { it.workspace }
        .distinct()
        .sortedWith(workspaceComparator)
    for (workspace in workspaces) {
      val items = tests.filter { it.kind == kind && it.workspace == workspace }.sortedBy { it.file }
      if (items.isNotEmpty()) {
        val first = items.first()
        val label = first.workspaceLabel ?: if (workspace == ".") null else workspace
        groups.add(IdeTestGroup(kind = kind, workspace = workspace, label = label, items = items))
      }
    }
  }
  return groups
}

fun applyIdeTestRunEvent(
  state: IdeTestsRunState,
  event: IdeTestRunEvent,
): IdeTestsRunState =
  when (event) {
    is IdeTestRunEvent.Start ->
      state.copy(
        runId = event.runId,
        running = true,
        queued = event.ids,
        currentId = event.ids.firstOrNull(),
        output = emptyList(),
        outcome = null,
        error = null,
        startedAtMs = event.startedAtMs,
        durationMs = null,
      )
    is IdeTestRunEvent.Output -> {
      val nextOutput = (state.output + event.line).takeLast(MAX_TEST_OUTPUT_LINES)
      state.copy(
        currentId = event.id ?: state.currentId,
        output = nextOutput,
      )
    }
    is IdeTestRunEvent.Result ->
      state.copy(
        results = state.results + (event.id to event.entry),
      )
    is IdeTestRunEvent.Done ->
      state.copy(
        running = false,
        currentId = null,
        outcome = event.outcome,
        durationMs = event.durationMs,
        error = event.error,
      )
  }

fun filterIdeTests(
  tests: List<IdeTestItem>,
  query: String,
): List<IdeTestItem> {
  val q = query.trim().lowercase()
  if (q.isEmpty()) return tests
  return tests.filter { item ->
    item.file.lowercase().contains(q) ||
      item.workspace.lowercase().contains(q) ||
      item.kind.wire.contains(q)
  }
}

private val TEST_CMD_REGEX = Regex("^/tests?(?:\\s+(.*))?$", RegexOption.IGNORE_CASE)

fun parseIdeTestCommand(input: String): String? {
  val match = TEST_CMD_REGEX.matchEntire(input.trim()) ?: return null
  return match.groupValues[1].trim()
}
