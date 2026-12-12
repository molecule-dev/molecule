package dev.molecule

import kotlinx.serialization.json.Json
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

object IdePanelIds {
  const val CHAT = "chat"
  const val EDITOR = "editor"
  const val PREVIEW = "preview"
  const val TERMINAL = "terminal"
  const val DEPLOY = "deploy"
  const val FILES = "files"
}

enum class IdePanelPosition(
  val wire: String,
) {
  Left("left"),
  Center("center"),
  Right("right"),
  Bottom("bottom"),
  ;

  companion object {
    fun fromWire(value: String?): IdePanelPosition? = entries.firstOrNull { it.wire == value }
  }
}

enum class IdeSplitDirection(
  val wire: String,
) {
  Horizontal("horizontal"),
  Vertical("vertical"),
  ;

  companion object {
    fun fromWire(value: String?): IdeSplitDirection? = entries.firstOrNull { it.wire == value }
  }
}

data class IdePanel(
  val id: String,
  val position: IdePanelPosition,
  val title: String = id.replaceFirstChar { it.uppercaseChar() },
  val minWidth: Double? = null,
  val minHeight: Double? = null,
  val defaultSize: Double? = null,
  val resizable: Boolean = true,
  val collapsible: Boolean = false,
  val visible: Boolean = true,
)

data class IdeTab(
  val id: String,
  val title: String,
  val panelId: String = IdePanelIds.EDITOR,
  val filePath: String? = null,
  val isDirty: Boolean = false,
  val isPinned: Boolean = false,
  val isPreview: Boolean = false,
)

data class IdeSplitPane(
  val id: String,
  val direction: IdeSplitDirection,
  val panelIds: List<String>,
  val ratios: List<Double> = emptyList(),
)

data class IdeCommand(
  val id: String,
  val label: String,
  val category: String = "general",
  val shortcut: String? = null,
  val description: String = "",
  val enabled: Boolean = true,
  val handler: () -> Unit = {},
)

data class IdeLayout(
  val panels: List<IdePanel>,
  val sizes: Map<IdePanelPosition, List<Double>>,
  val splits: List<IdeSplitPane> = emptyList(),
)

data class IdeState(
  val layout: IdeLayout,
  val activePanel: String? = null,
  val collapsedPanels: Set<String> = emptySet(),
  val isFullscreen: Boolean = false,
  val tabs: List<IdeTab> = emptyList(),
  val activeTabId: String? = null,
)

interface IdeStorageAdapter {
  fun getItem(key: String): String?

  fun setItem(
    key: String,
    value: String,
  )

  fun removeItem(key: String)
}

class MemoryIdeStorageAdapter : IdeStorageAdapter {
  private val data = mutableMapOf<String, String>()

  override fun getItem(key: String): String? = data[key]

  override fun setItem(
    key: String,
    value: String,
  ) {
    data[key] = value
  }

  override fun removeItem(key: String) {
    data.remove(key)
  }

  fun keys(): Set<String> = data.keys.toSet()
}

fun Storage.asIdeStorageAdapter(): IdeStorageAdapter =
  object : IdeStorageAdapter {
    override fun getItem(key: String): String? = this@asIdeStorageAdapter.get(key)

    override fun setItem(
      key: String,
      value: String,
    ) {
      this@asIdeStorageAdapter.put(key, value)
    }

    override fun removeItem(key: String) {
      this@asIdeStorageAdapter.remove(key)
    }
  }

const val DEFAULT_IDE_STORAGE_KEY = "molecule-workspace-layout"

val DEFAULT_IDE_LAYOUT =
  IdeLayout(
    panels =
      listOf(
        IdePanel(
          id = IdePanelIds.CHAT,
          position = IdePanelPosition.Left,
          title = "Chat",
          defaultSize = 25.0,
          resizable = true,
          collapsible = true,
          visible = true,
        ),
        IdePanel(
          id = IdePanelIds.EDITOR,
          position = IdePanelPosition.Center,
          title = "Editor",
          defaultSize = 50.0,
          resizable = true,
          collapsible = false,
          visible = true,
        ),
        IdePanel(
          id = IdePanelIds.PREVIEW,
          position = IdePanelPosition.Right,
          title = "Preview",
          defaultSize = 25.0,
          resizable = true,
          collapsible = true,
          visible = true,
        ),
      ),
    sizes =
      mapOf(
        IdePanelPosition.Left to listOf(25.0),
        IdePanelPosition.Center to listOf(50.0),
        IdePanelPosition.Right to listOf(25.0),
        IdePanelPosition.Bottom to emptyList(),
      ),
  )

data class IdeConfig(
  val defaultLayout: IdeLayout = DEFAULT_IDE_LAYOUT,
  val persistLayout: Boolean = false,
  val storageKey: String = DEFAULT_IDE_STORAGE_KEY,
  val storage: IdeStorageAdapter? = null,
)

interface IdeProvider {
  val name: String

  fun getLayout(): IdeLayout

  fun getState(): IdeState

  fun setLayout(layout: IdeLayout)

  fun togglePanel(panelId: String)

  fun resizePanel(
    panelId: String,
    size: Double,
  )

  fun setActivePanel(panelId: String)

  fun setFullscreen(fullscreen: Boolean)

  fun openTab(tab: IdeTab)

  fun closeTab(tabId: String)

  fun setActiveTab(tabId: String)

  fun pinTab(
    tabId: String,
    pinned: Boolean = true,
  )

  fun markTabDirty(
    tabId: String,
    dirty: Boolean,
  )

  fun reorderTab(
    fromIndex: Int,
    toIndex: Int,
  )

  fun splitPanel(split: IdeSplitPane)

  fun closeSplit(splitId: String)

  fun registerCommand(command: IdeCommand): () -> Unit

  fun unregisterCommand(commandId: String): Boolean

  fun executeCommand(commandId: String): Boolean

  fun getCommands(): List<IdeCommand>

  fun subscribe(callback: (IdeState) -> Unit): () -> Unit

  fun resetLayout()
}

val ideKey = Key<IdeProvider>("ide")

fun Registry.bondIde(provider: IdeProvider) {
  bond(ideKey, provider)
}

fun Registry.ideOrNull(): IdeProvider? = get(ideKey)

fun Registry.hasIde(): Boolean = isBonded(ideKey)

fun Registry.ide(): IdeProvider = get(ideKey) ?: error("IDE workspace provider not configured. Bond an IDE provider first.")

fun ideLayoutToJson(layout: IdeLayout): JsonObject =
  buildJsonObject {
    put(
      "panels",
      buildJsonArray {
        for (panel in layout.panels) {
          add(
            buildJsonObject {
              put("id", panel.id)
              put("position", panel.position.wire)
              put("title", panel.title)
              panel.minWidth?.let { put("minWidth", it) }
              panel.minHeight?.let { put("minHeight", it) }
              panel.defaultSize?.let { put("defaultSize", it) }
              put("resizable", panel.resizable)
              put("collapsible", panel.collapsible)
              put("visible", panel.visible)
            },
          )
        }
      },
    )
    put(
      "sizes",
      buildJsonObject {
        for (pos in IdePanelPosition.entries) {
          val values = layout.sizes[pos].orEmpty()
          put(
            pos.wire,
            buildJsonArray {
              for (v in values) add(JsonPrimitive(v))
            },
          )
        }
      },
    )
    if (layout.splits.isNotEmpty()) {
      put(
        "splits",
        buildJsonArray {
          for (split in layout.splits) {
            add(
              buildJsonObject {
                put("id", split.id)
                put("direction", split.direction.wire)
                put(
                  "panelIds",
                  buildJsonArray {
                    for (pid in split.panelIds) add(JsonPrimitive(pid))
                  },
                )
                put(
                  "ratios",
                  buildJsonArray {
                    for (r in split.ratios) add(JsonPrimitive(r))
                  },
                )
              },
            )
          }
        },
      )
    }
  }

fun ideLayoutFromJson(obj: JsonObject): IdeLayout? {
  val panelsJson = obj["panels"]?.let { runCatching { it.jsonArray }.getOrNull() } ?: return null
  val panels =
    panelsJson.mapNotNull { elem ->
      val p = runCatching { elem.jsonObject }.getOrNull() ?: return@mapNotNull null
      val id = p["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
      val position =
        IdePanelPosition.fromWire(p["position"]?.jsonPrimitive?.contentOrNull)
          ?: return@mapNotNull null
      IdePanel(
        id = id,
        position = position,
        title = p["title"]?.jsonPrimitive?.contentOrNull ?: id.replaceFirstChar { it.uppercaseChar() },
        minWidth = p["minWidth"]?.jsonPrimitive?.doubleOrNull,
        minHeight = p["minHeight"]?.jsonPrimitive?.doubleOrNull,
        defaultSize = p["defaultSize"]?.jsonPrimitive?.doubleOrNull,
        resizable = p["resizable"]?.jsonPrimitive?.booleanOrNull ?: true,
        collapsible = p["collapsible"]?.jsonPrimitive?.booleanOrNull ?: false,
        visible = p["visible"]?.jsonPrimitive?.booleanOrNull ?: true,
      )
    }
  val sizesObj = obj["sizes"]?.let { runCatching { it.jsonObject }.getOrNull() }
  val sizes =
    IdePanelPosition.entries.associateWith { pos ->
      sizesObj
        ?.get(pos.wire)
        ?.let { runCatching { it.jsonArray }.getOrNull() }
        ?.mapNotNull { it.jsonPrimitive.doubleOrNull }
        .orEmpty()
    }
  val splits =
    obj["splits"]
      ?.let { runCatching { it.jsonArray }.getOrNull() }
      ?.mapNotNull { elem ->
        val s = runCatching { elem.jsonObject }.getOrNull() ?: return@mapNotNull null
        val id = s["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val dir =
          IdeSplitDirection.fromWire(s["direction"]?.jsonPrimitive?.contentOrNull)
            ?: return@mapNotNull null
        val pids =
          s["panelIds"]
            ?.let { runCatching { it.jsonArray }.getOrNull() }
            ?.mapNotNull { it.jsonPrimitive.contentOrNull }
            .orEmpty()
        val ratios =
          s["ratios"]
            ?.let { runCatching { it.jsonArray }.getOrNull() }
            ?.mapNotNull { it.jsonPrimitive.doubleOrNull }
            .orEmpty()
        IdeSplitPane(id = id, direction = dir, panelIds = pids, ratios = ratios)
      }.orEmpty()
  return IdeLayout(panels = panels, sizes = sizes, splits = splits)
}

class DefaultIdeProvider(
  config: IdeConfig = IdeConfig(),
) : IdeProvider {
  override val name: String = "default"
  private val defaultLayout: IdeLayout = cloneLayout(config.defaultLayout)
  private val persistLayout: Boolean = config.persistLayout
  private val storageKey: String = config.storageKey
  private val storage: IdeStorageAdapter? = config.storage
  private val subscribers = mutableSetOf<(IdeState) -> Unit>()
  private val commands = linkedMapOf<String, IdeCommand>()
  private var state: IdeState

  init {
    val savedLayout = loadPersistedLayout()
    state =
      IdeState(
        layout = savedLayout ?: cloneLayout(defaultLayout),
        activePanel = null,
        collapsedPanels = emptySet(),
        isFullscreen = false,
      )
  }

  override fun getLayout(): IdeLayout = state.layout

  override fun getState(): IdeState = state

  override fun setLayout(layout: IdeLayout) {
    state = state.copy(layout = cloneLayout(layout))
    persist()
    notifySubscribers()
  }

  override fun togglePanel(panelId: String) {
    val nextCollapsed = state.collapsedPanels.toMutableSet()
    if (!nextCollapsed.add(panelId)) {
      nextCollapsed.remove(panelId)
    }
    state = state.copy(collapsedPanels = nextCollapsed.toSet())
    notifySubscribers()
  }

  override fun resizePanel(
    panelId: String,
    size: Double,
  ) {
    val panel = state.layout.panels.firstOrNull { it.id == panelId } ?: return
    val position = panel.position
    val positionPanels = state.layout.panels.filter { it.position == position }
    val panelIndex = positionPanels.indexOfFirst { it.id == panelId }
    if (panelIndex < 0) return

    val updatedSizes = state.layout.sizes.toMutableMap()
    val positionSizes = updatedSizes[position].orEmpty().toMutableList()
    while (positionSizes.size <= panelIndex) {
      positionSizes.add(positionPanels[positionSizes.size].defaultSize ?: 0.0)
    }
    positionSizes[panelIndex] = size
    updatedSizes[position] = positionSizes.toList()

    state = state.copy(layout = state.layout.copy(sizes = updatedSizes.toMap()))
    persist()
    notifySubscribers()
  }

  override fun setActivePanel(panelId: String) {
    state = state.copy(activePanel = panelId)
    notifySubscribers()
  }

  override fun setFullscreen(fullscreen: Boolean) {
    if (state.isFullscreen == fullscreen) return
    state = state.copy(isFullscreen = fullscreen)
    notifySubscribers()
  }

  override fun openTab(tab: IdeTab) {
    val existingIndex = state.tabs.indexOfFirst { it.id == tab.id }
    val nextTabs =
      if (existingIndex >= 0) {
        state.tabs.toMutableList().apply { set(existingIndex, tab) }
      } else {
        val base =
          if (tab.isPreview) {
            state.tabs.filterNot { it.isPreview && !it.isDirty && !it.isPinned && it.panelId == tab.panelId }
          } else {
            state.tabs
          }
        base + tab
      }
    val ordered = partitionPinnedTabs(nextTabs)
    state = state.copy(tabs = ordered, activeTabId = tab.id)
    notifySubscribers()
  }

  override fun closeTab(tabId: String) {
    val index = state.tabs.indexOfFirst { it.id == tabId }
    if (index < 0) return
    val nextTabs = state.tabs.filterNot { it.id == tabId }
    val nextActive =
      if (state.activeTabId == tabId) {
        nextTabs.getOrNull(index)?.id ?: nextTabs.lastOrNull()?.id
      } else {
        state.activeTabId
      }
    state = state.copy(tabs = nextTabs, activeTabId = nextActive)
    notifySubscribers()
  }

  override fun setActiveTab(tabId: String) {
    if (state.tabs.none { it.id == tabId }) return
    state = state.copy(activeTabId = tabId)
    notifySubscribers()
  }

  override fun pinTab(
    tabId: String,
    pinned: Boolean,
  ) {
    if (state.tabs.none { it.id == tabId }) return
    val updated =
      state.tabs.map { tab ->
        if (tab.id == tabId) tab.copy(isPinned = pinned, isPreview = if (pinned) false else tab.isPreview) else tab
      }
    state = state.copy(tabs = partitionPinnedTabs(updated))
    notifySubscribers()
  }

  override fun markTabDirty(
    tabId: String,
    dirty: Boolean,
  ) {
    if (state.tabs.none { it.id == tabId }) return
    val updated =
      state.tabs.map { tab ->
        if (tab.id == tabId) tab.copy(isDirty = dirty, isPreview = if (dirty) false else tab.isPreview) else tab
      }
    state = state.copy(tabs = updated)
    notifySubscribers()
  }

  override fun reorderTab(
    fromIndex: Int,
    toIndex: Int,
  ) {
    if (fromIndex !in state.tabs.indices || toIndex !in state.tabs.indices || fromIndex == toIndex) return
    val list = state.tabs.toMutableList()
    val moving = list.removeAt(fromIndex)
    list.add(toIndex, moving)
    state = state.copy(tabs = partitionPinnedTabs(list))
    notifySubscribers()
  }

  override fun splitPanel(split: IdeSplitPane) {
    val remaining = state.layout.splits.filterNot { it.id == split.id }
    state = state.copy(layout = state.layout.copy(splits = remaining + split))
    persist()
    notifySubscribers()
  }

  override fun closeSplit(splitId: String) {
    val nextSplits = state.layout.splits.filterNot { it.id == splitId }
    if (nextSplits.size == state.layout.splits.size) return
    state = state.copy(layout = state.layout.copy(splits = nextSplits))
    persist()
    notifySubscribers()
  }

  override fun registerCommand(command: IdeCommand): () -> Unit {
    commands[command.id] = command
    return {
      if (commands[command.id] == command) {
        commands.remove(command.id)
      }
    }
  }

  override fun unregisterCommand(commandId: String): Boolean = commands.remove(commandId) != null

  override fun executeCommand(commandId: String): Boolean {
    val command = commands[commandId] ?: return false
    if (!command.enabled) return false
    command.handler()
    return true
  }

  override fun getCommands(): List<IdeCommand> = commands.values.toList()

  override fun subscribe(callback: (IdeState) -> Unit): () -> Unit {
    subscribers.add(callback)
    return { subscribers.remove(callback) }
  }

  override fun resetLayout() {
    state =
      state.copy(
        layout = cloneLayout(defaultLayout),
        activePanel = null,
        collapsedPanels = emptySet(),
        isFullscreen = false,
      )
    persist()
    notifySubscribers()
  }

  private fun notifySubscribers() {
    val snapshot = state
    for (cb in subscribers.toList()) {
      cb(snapshot)
    }
  }

  private fun persist() {
    val adapter = storage ?: return
    if (!persistLayout) return
    runCatching {
      val payload =
        buildJsonObject {
          put("layout", ideLayoutToJson(state.layout))
          put(
            "collapsedPanels",
            buildJsonArray {
              for (id in state.collapsedPanels) add(JsonPrimitive(id))
            },
          )
        }
      adapter.setItem(storageKey, payload.toString())
    }
  }

  private fun loadPersistedLayout(): IdeLayout? {
    val adapter = storage ?: return null
    if (!persistLayout) return null
    return runCatching {
      val raw = adapter.getItem(storageKey) ?: return null
      val parsed = Json.parseToJsonElement(raw).jsonObject
      val layoutObj = parsed["layout"]?.jsonObject ?: return null
      ideLayoutFromJson(layoutObj)
    }.getOrNull()
  }

  private fun cloneLayout(layout: IdeLayout): IdeLayout =
    IdeLayout(
      panels = layout.panels.toList(),
      sizes = layout.sizes.mapValues { (_, values) -> values.toList() },
      splits = layout.splits.toList(),
    )

  private fun partitionPinnedTabs(tabs: List<IdeTab>): List<IdeTab> {
    val pinned = tabs.filter { it.isPinned }
    val unpinned = tabs.filterNot { it.isPinned }
    return pinned + unpinned
  }
}

fun createIdeProvider(config: IdeConfig = IdeConfig()): DefaultIdeProvider = DefaultIdeProvider(config)
