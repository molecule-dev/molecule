package dev.molecule

import androidx.compose.animation.core.animate
import androidx.compose.foundation.gestures.rememberScrollableState
import androidx.compose.foundation.gestures.scrollable
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.semantics.ScrollAxisRange
import androidx.compose.ui.semantics.horizontalScrollAxisRange
import androidx.compose.ui.semantics.scrollBy
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.verticalScrollAxisRange
import androidx.compose.ui.unit.Constraints
import kotlin.math.roundToInt
import androidx.compose.foundation.gestures.Orientation as GestureOrientation

enum class ScrollAlignment { Start, Center, End, Auto }

enum class ScrollBehavior { Auto, Smooth }

enum class ScrollAxis { Vertical, Horizontal }

data class VirtualItem(
  val key: String,
  val index: Int,
  val start: Int,
  val size: Int,
  val lane: Int,
) {
  val end get() = start + size
}

/** Coordinates are physical pixels. Keys must be unique across lanes. */
data class VirtualScrollOptions(
  val count: Int,
  val estimateSize: (Int) -> Int,
  val axis: ScrollAxis = ScrollAxis.Vertical,
  val overscan: Int = 1,
  val paddingStart: Int = 0,
  val paddingEnd: Int = 0,
  val gap: Int = 0,
  val lanes: Int = 1,
  val isRtl: Boolean = false,
  val initialOffset: Int = 0,
  val getItemKey: (Int) -> String = { it.toString() },
  val enabled: Boolean = true,
  val onChange: (Virtualizer) -> Unit = {},
) {
  init {
    require(count >= 0 && lanes > 0 && gap >= 0 && overscan >= 0 && paddingStart >= 0 && paddingEnd >= 0)
  }
}

fun interface VirtualScrollProvider {
  fun createVirtualizer(
    viewport: Int,
    configuration: VirtualScrollOptions,
  ): Virtualizer
}

val virtualScrollKey = Key<VirtualScrollProvider>("virtual-scroll")
val composeVirtualScroll = VirtualScrollProvider { size, options -> Virtualizer(size, options) }

class Virtualizer(
  viewport: Int,
  initial: VirtualScrollOptions,
) {
  var configuration by mutableStateOf(initial)
    private set
  var viewportSize by mutableIntStateOf(viewport.coerceAtLeast(0))
    private set
  var offset by mutableIntStateOf(0)
    private set
  var isScrolling by mutableStateOf(false)
    internal set
  private val sizes = mutableMapOf<String, Int>()
  private var ordered = emptyList<VirtualItem>()
  private var columns by mutableStateOf<List<List<VirtualItem>>>(emptyList())
  var totalSize by mutableIntStateOf(0)
    private set
  val maxOffset get() = (totalSize - viewportSize).coerceAtLeast(0)
  private var destroyed = false
  private var generation = 0

  init {
    rebuild()
    offset = initial.initialOffset.coerceIn(0, maxOffset)
  }

  private fun rebuild() {
    val o = configuration
    val lanes = List(o.lanes) { mutableListOf<VirtualItem>() }
    val starts = IntArray(o.lanes) { o.paddingStart }
    val keys = mutableSetOf<String>()
    ordered =
      List(if (o.enabled)o.count else 0) { index ->
        val lane = starts.indices.minBy { starts[it] }
        val key = o.getItemKey(index)
        require(keys.add(key)) { "Duplicate virtual item key $key" }
        val size = sizes[key] ?: o.estimateSize(index)
        require(size > 0)
        val item = VirtualItem(key, index, starts[lane], size, lane)
        lanes[lane].add(item)
        starts[lane] = item.end + o.gap
        item
      }
    sizes.keys.retainAll(keys)
    columns = lanes
    totalSize = (lanes.maxOf { it.lastOrNull()?.end ?: o.paddingStart }) + o.paddingEnd
    offset = offset.coerceIn(0, maxOffset)
  }

  fun getVirtualItems(): List<VirtualItem> {
    if (viewportSize == 0 || destroyed) return emptyList()
    val result = mutableListOf<VirtualItem>()
    for (lane in columns) {
      var low = 0
      var high = lane.size
      while (low < high) {
        val middle = (low + high) ushr 1
        if (lane[middle].end <= offset)low = middle + 1 else high = middle
      }
      val start = (low - configuration.overscan).coerceAtLeast(0)
      while (low < lane.size && lane[low].start < offset + viewportSize)low++
      result.addAll(lane.subList(start, minOf(lane.size, low + configuration.overscan)))
    }
    return result.sortedBy { it.index }
  }

  fun scrollByPixels(delta: Int): Int {
    if (destroyed || !configuration.enabled) return 0
    val before = offset
    offset = (before.toLong() + delta).coerceIn(0, maxOffset.toLong()).toInt()
    if (before != offset)configuration.onChange(this)
    return offset - before
  }

  suspend fun scrollToOffset(
    target: Int,
    behavior: ScrollBehavior = ScrollBehavior.Auto,
    align: ScrollAlignment = ScrollAlignment.Start,
  ) {
    if (destroyed || !configuration.enabled) return
    val token = ++generation
    val adjusted =
      when (align) {
        ScrollAlignment.Start -> target
        ScrollAlignment.Center -> target - viewportSize / 2
        ScrollAlignment.End -> target - viewportSize
        ScrollAlignment.Auto -> target
      }
    val to = adjusted.coerceIn(0, maxOffset)
    isScrolling = true
    try {
      if (behavior == ScrollBehavior.Auto) {
        scrollByPixels(to - offset)
      } else {
        animate(offset.toFloat(), to.toFloat()) { value, _ -> if (token == generation)scrollByPixels(value.roundToInt() - offset) }
      }
    } finally {
      if (token == generation)isScrolling = false
    }
  }

  suspend fun scrollToIndex(
    index: Int,
    align: ScrollAlignment = ScrollAlignment.Auto,
    behavior: ScrollBehavior = ScrollBehavior.Auto,
  ) {
    val item = ordered.getOrNull(index) ?: return
    val target =
      when (align) {
        ScrollAlignment.Start -> item.start
        ScrollAlignment.End -> item.end - viewportSize
        ScrollAlignment.Center -> item.start + (item.size - viewportSize) / 2
        ScrollAlignment.Auto ->
          when {
            item.start < offset -> item.start
            item.end > offset + viewportSize -> item.end - viewportSize
            else -> return
          }
      }
    scrollToOffset(target, behavior, ScrollAlignment.Start)
  }

  fun measureElement(
    index: Int,
    measuredSize: Int,
  ) = resizeItem(index, measuredSize)

  fun setViewport(size: Int) {
    require(size >= 0)
    if (size == viewportSize || destroyed) return
    viewportSize = size
    offset = offset.coerceAtMost(maxOffset)
    configuration.onChange(this)
  }

  fun measure() {
    if (destroyed) return
    sizes.clear()
    rebuild()
    configuration.onChange(this)
  }

  fun resizeItem(
    index: Int,
    size: Int,
  ) {
    require(size > 0)
    val item = ordered.getOrNull(index) ?: return
    if (item.size == size) return
    sizes[item.key] = size
    rebuild()
    configuration.onChange(this)
  }

  fun setCount(count: Int) = setOptions(configuration.copy(count = count))

  fun updateOptions(
    count: Int = configuration.count,
    overscan: Int = configuration.overscan,
    gap: Int = configuration.gap,
    lanes: Int = configuration.lanes,
    enabled: Boolean = configuration.enabled,
    axis: ScrollAxis = configuration.axis,
    isRtl: Boolean = configuration.isRtl,
  ) = setOptions(
    configuration.copy(
      count = count,
      overscan = overscan,
      gap = gap,
      lanes = lanes,
      enabled = enabled,
      axis = axis,
      isRtl = isRtl,
    ),
  )

  fun setOptions(value: VirtualScrollOptions) {
    if (destroyed) return
    configuration = value
    rebuild()
    configuration.onChange(this)
  }

  fun destroy() {
    destroyed = true
    generation++
    sizes.clear()
    isScrolling = false
    ordered = emptyList()
    columns = emptyList()
    totalSize = 0
    offset = 0
  }
}

fun Registry.setVirtualScrollProvider(provider: VirtualScrollProvider) = bond(virtualScrollKey, provider)

fun Registry.hasVirtualScrollProvider(): Boolean = isBonded(virtualScrollKey)

fun Registry.getVirtualScrollProvider(): VirtualScrollProvider = getProvider(virtualScrollKey)

@Composable
fun MoleculeVirtualList(
  model: Virtualizer,
  modifier: Modifier = Modifier,
  item: @Composable (VirtualItem) -> Unit,
) {
  val config = model.configuration
  val vertical = config.axis == ScrollAxis.Vertical
  val reverse = !vertical && config.isRtl
  val scroll =
    rememberScrollableState { delta ->
      val sign = if (reverse) 1 else -1
      model.scrollByPixels((delta * sign).roundToInt()).toFloat() * sign
    }
  LaunchedEffect(model, scroll.isScrollInProgress) { model.isScrolling = scroll.isScrollInProgress }
  val visible = model.getVirtualItems()
  Layout(
    {
      visible.forEach { entry ->
        key(entry.key) {
          androidx.compose.foundation.layout.Box(
            Modifier.onSizeChanged {
              val size = if (vertical)it.height else it.width
              if (size > 0)model.resizeItem(entry.index, size)
            },
          ) { item(entry) }
        }
      }
    },
    modifier
      .clipToBounds()
      .onSizeChanged { model.setViewport(if (vertical)it.height else it.width) }
      .scrollable(scroll, if (vertical)GestureOrientation.Vertical else GestureOrientation.Horizontal, enabled = config.enabled)
      .semantics {
        val range = ScrollAxisRange({ model.offset.toFloat() }, { model.maxOffset.toFloat() }, reverse)
        if (vertical)verticalScrollAxisRange = range else horizontalScrollAxisRange = range
        scrollBy { x, y -> model.scrollByPixels((if (vertical)y else x).roundToInt()) != 0 }
      },
  ) { measurables, constraints ->
    require(constraints.hasBoundedHeight && constraints.hasBoundedWidth)
    val width = constraints.maxWidth
    val height = constraints.maxHeight
    val laneSize = (if (vertical)width else height) / config.lanes
    val childConstraints = if (vertical)Constraints.fixedWidth(laneSize) else Constraints.fixedHeight(laneSize)
    val children = measurables.map { it.measure(childConstraints) }
    layout(width, height) {
      children.forEachIndexed { i, placeable ->
        val entry = visible[i]
        val pos = entry.start - model.offset
        val cross = entry.lane * laneSize
        if (vertical) {
          placeable.place(if (config.isRtl)width - cross - placeable.width else cross, pos)
        } else {
          placeable.place(if (reverse)width - pos - placeable.width else pos, cross)
        }
      }
    }
  }
}
