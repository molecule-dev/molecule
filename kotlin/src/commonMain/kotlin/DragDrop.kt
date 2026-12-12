package dev.molecule
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

enum class SortAxis { Vertical, Horizontal, Both }

enum class SortStrategy { Vertical, Horizontal, Grid }

enum class DragReason { Drop, Cancel, Unmount }

data class DragEventData(
  val id: String,
  val data: Any?,
  val overId: String? = null,
  val reason: DragReason? = null,
)

data class DragCallbacks(
  val start: (DragEventData) -> Unit = {},
  val move: (DragEventData) -> Unit = {},
  val over: (DragEventData) -> Unit = {},
  val end: (DragEventData) -> Unit = {},
)

data class ReorderableItem<T>(
  val id: String,
  val data: T,
  val locked: Boolean = false,
)

class SortableList<T>(
  items: List<ReorderableItem<T>>,
  val axis: SortAxis = SortAxis.Vertical,
  val strategy: SortStrategy = SortStrategy.Vertical,
  val handle: Boolean = true,
  disabled: Boolean = false,
  private val onReorder: (List<ReorderableItem<T>>) -> Unit,
) : AutoCloseable {
  var items by mutableStateOf(validated(items))
    private set
  var activeId by mutableStateOf<String?>(null)
    private set
  var disabled by mutableStateOf(disabled)
    private set
  private var closed = false

  private fun validated(next: List<ReorderableItem<T>>): List<ReorderableItem<T>> {
    require(next.all { it.id.isNotBlank() } && next.distinctBy { it.id }.size == next.size)
    return next.toList()
  }

  fun replace(next: List<ReorderableItem<T>>) {
    check(!closed)
    items = validated(next)
    if (items.none { it.id == activeId && !it.locked }) cancel()
  }

  fun disable(value: Boolean) {
    disabled = value
    if (value) cancel()
  }

  fun begin(id: String): Boolean {
    if (disabled || closed || activeId != null || items.none { it.id == id && !it.locked }) return false
    activeId = id
    return true
  }

  fun cancel() {
    activeId = null
  }

  fun drop(over: String?): Boolean {
    val from = items.indexOfFirst { it.id == activeId && !it.locked }
    val to = items.indexOfFirst { it.id == over }
    cancel()
    if (closed || disabled || from < 0 || to < 0 || from == to) return false
    val result = items.toMutableList()
    result.add(to, result.removeAt(from))
    items = result.toList()
    onReorder(items.toList())
    return true
  }

  override fun close() {
    cancel()
    closed = true
  }
}

interface DragDropProvider {
  fun <T> createSortable(
    items: List<ReorderableItem<T>>,
    axis: SortAxis = SortAxis.Vertical,
    strategy: SortStrategy = SortStrategy.Vertical,
    handle: Boolean = true,
    disabled: Boolean = false,
    onReorder: (List<ReorderableItem<T>>) -> Unit,
  ): SortableList<T>

  fun createDraggable(
    id: String,
    data: Any? = null,
    disabled: Boolean = false,
  ): DragSource

  fun createDroppable(
    id: String,
    accept: Set<String>? = null,
    disabled: Boolean = false,
    onDrop: (Any?, String) -> Unit,
  ): DropZone
}

class DragSource internal constructor(
  private val owner: DragContext,
  val id: String,
  var data: Any?,
  disabled: Boolean,
  val type: String? = null,
) : AutoCloseable {
  val dragging get() = owner.active === this
  var disabled by mutableStateOf(disabled)
    private set

  fun disable(value: Boolean) {
    disabled = value
    if (value && dragging) owner.finish(DragReason.Cancel)
  }

  fun begin() = owner.begin(this)

  override fun close() = owner.remove(this)
}

class DropZone internal constructor(
  private val owner: DragContext,
  val id: String,
  private val accept: Set<String>?,
  disabled: Boolean,
  internal val onDrop: (Any?, String) -> Unit,
) : AutoCloseable {
  val over get() = owner.target === this
  var disabled by mutableStateOf(disabled)
    private set

  fun disable(value: Boolean) {
    disabled = value
    if (value && over) owner.move(null)
  }

  internal fun accepts(source: DragSource): Boolean {
    if (disabled) return false
    if (accept == null) return true
    val sourceType = source.type ?: (source.data as? Map<*, *>)?.get("type")?.toString()
    return (sourceType != null && sourceType in accept) || source.id in accept
  }

  override fun close() = owner.remove(this)
}

val dragDropKey = Key<DragDropProvider>("drag-drop")

fun Registry.setDragDropProvider(provider: DragDropProvider) = bond(dragDropKey, provider)

fun Registry.hasDragDropProvider(): Boolean = isBonded(dragDropKey)

fun Registry.getDragDropProvider(): DragDropProvider = getProvider(dragDropKey)

class DragContext(
  private val callbacks: DragCallbacks = DragCallbacks(),
) : DragDropProvider,
  AutoCloseable {
  private val sources = mutableMapOf<String, DragSource>()
  private val targets = mutableMapOf<String, DropZone>()
  private var closed = false
  internal var active by mutableStateOf<DragSource?>(null)
    private set
  internal var target by mutableStateOf<DropZone?>(null)
    private set

  override fun <T> createSortable(
    items: List<ReorderableItem<T>>,
    axis: SortAxis,
    strategy: SortStrategy,
    handle: Boolean,
    disabled: Boolean,
    onReorder: (List<ReorderableItem<T>>) -> Unit,
  ): SortableList<T> {
    check(!closed)
    return SortableList(items, axis, strategy, handle, disabled, onReorder)
  }

  override fun createDraggable(
    id: String,
    data: Any?,
    disabled: Boolean,
  ): DragSource {
    check(!closed)
    require(id.isNotBlank() && id !in sources)
    return DragSource(this, id, data, disabled).also { sources[id] = it }
  }

  fun createTypedDraggable(
    id: String,
    type: String,
    data: Any? = null,
    disabled: Boolean = false,
  ): DragSource {
    check(!closed)
    require(id.isNotBlank() && id !in sources)
    return DragSource(this, id, data, disabled, type = type).also { sources[id] = it }
  }

  override fun createDroppable(
    id: String,
    accept: Set<String>?,
    disabled: Boolean,
    onDrop: (Any?, String) -> Unit,
  ): DropZone {
    check(!closed)
    require(id.isNotBlank() && id !in targets)
    return DropZone(this, id, accept?.toSet(), disabled, onDrop).also { targets[id] = it }
  }

  internal fun begin(source: DragSource): Boolean {
    if (closed || active != null || source.disabled || sources[source.id] !== source) return false
    active = source
    callbacks.start(DragEventData(source.id, source.data))
    return true
  }

  fun move(id: String?) {
    val source = active ?: return
    val next = targets[id]?.takeIf { it.accepts(source) }
    val changed = target !== next
    target = next
    val event = DragEventData(source.id, source.data, next?.id)
    callbacks.move(event)
    if (changed && next != null && target === next) callbacks.over(event)
  }

  fun finish(reason: DragReason = DragReason.Drop) {
    val source = active ?: return
    val destination = target?.takeIf { reason == DragReason.Drop && it.accepts(source) }
    val event = DragEventData(source.id, source.data, destination?.id, reason)
    active = null
    target = null
    try {
      destination?.onDrop?.invoke(event.data, event.id)
    } finally {
      callbacks.end(event)
    }
  }

  internal fun remove(source: DragSource) {
    if (sources[source.id] !== source) return
    sources.remove(source.id)
    if (source.dragging) finish(DragReason.Unmount)
  }

  internal fun remove(zone: DropZone) {
    if (targets[zone.id] !== zone) return
    targets.remove(zone.id)
    if (zone.over) move(null)
  }

  override fun close() {
    closed = true
    sources.clear()
    targets.clear()
    finish(DragReason.Unmount)
  }
}
