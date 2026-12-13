package dev.molecule
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.constrainHeight

data class BentoItem(
  val id: String,
  val colSpan: Int = 4,
  val rowSpan: Int = 1,
  val area: String? = null,
  val content: ContentSlot,
)

internal data class GridCell(
  val x: Int,
  val y: Int,
  val columns: Int,
  val rows: Int,
)

internal fun bentoCells(
  items: List<BentoItem>,
  columns: Int,
  areas: List<List<String>>,
): List<GridCell> {
  require(columns > 0 && items.distinctBy { it.id }.size == items.size)
  require(areas.all { it.size == columns })
  val reserved = mutableSetOf<Pair<Int, Int>>()
  val regions = mutableMapOf<String, GridCell>()
  for ((y, row) in areas.withIndex()) {
    for ((x, name) in row.withIndex()) {
      if (name == ".") continue
      reserved.add(x to y)
      val prev = regions[name]
      val left = minOf(prev?.x ?: x, x)
      val right = maxOf((prev?.x ?: x) + (prev?.columns ?: 1), x + 1)
      val top = prev?.y ?: y
      regions[name] = GridCell(left, top, right - left, y - top + 1)
    }
  }
  for ((name, cell) in regions) {
    for (y in cell.y until cell.y + cell.rows) {
      for (x in cell.x until cell.x + cell.columns) {
        require(areas[y][x] == name) {
          "Grid areas must be rectangular"
        }
      }
    }
  }
  var cursor = 0
  val assigned = mutableSetOf<String>()
  return items.map { item ->
    if (areas.isNotEmpty() && item.area != null) {
      require(assigned.add(item.area))
      return@map regions.getValue(item.area)
    }
    val w = if (areas.isEmpty()) item.colSpan.coerceIn(1, columns) else 1
    val h = if (areas.isEmpty()) item.rowSpan.coerceIn(1, 6) else 1
    while (true) {
      val x = cursor % columns
      val y = cursor / columns
      if (x + w <= columns && (0 until h).all { dy -> (0 until w).none { dx -> (x + dx to y + dy) in reserved } }) break
      cursor++
    }
    val x = cursor % columns
    val y = cursor / columns
    repeat(h) { dy -> repeat(w) { dx -> reserved.add(x + dx to y + dy) } }
    cursor += w
    GridCell(x, y, w, h)
  }
}

@Composable
fun MoleculeBentoGrid(
  items: List<BentoItem>,
  modifier: Modifier = Modifier,
  areas: List<List<String>> = emptyList(),
  columns: Int = 12,
  gap: Dp = LocalTokens.current.gap,
) {
  val count = areas.firstOrNull()?.size ?: columns
  val cells = bentoCells(items, count, areas)
  Layout(content = { items.forEach { item -> key(item.id) { Box { item.content() } } } }, modifier = modifier) { measurables, constraints ->
    require(constraints.hasBoundedWidth)
    val width = constraints.maxWidth
    val gutter = gap.roundToPx().coerceIn(0, width / count)

    fun boundary(x: Int) = ((width.toLong() + gutter) * x / count).toInt()
    val children =
      measurables.mapIndexed { i, m ->
        val cell = cells[i]
        val available = boundary(cell.x + cell.columns) - boundary(cell.x) - gutter
        m.measure(Constraints.fixedWidth(available.coerceAtLeast(0)))
      }
    val rows = cells.maxOfOrNull { it.y + it.rows } ?: 0
    val heights = IntArray(rows)
    for (i in cells.indices.sortedBy { cells[it].rows }) {
      val cell = cells[i]
      val range = cell.y until cell.y + cell.rows
      val needed = children[i].height - (cell.rows - 1) * gutter - range.sumOf { heights[it] }
      if (needed > 0) range.forEachIndexed { j, y -> heights[y] += needed / cell.rows + if (j < needed % cell.rows) 1 else 0 }
    }
    val offsets = IntArray(rows + 1)
    for (y in heights.indices) offsets[y + 1] = offsets[y] + heights[y] + gutter
    layout(width, constraints.constrainHeight((offsets.last() - gutter).coerceAtLeast(0))) {
      children.forEachIndexed { i, child -> child.placeRelative(boundary(cells[i].x), offsets[cells[i].y]) }
    }
  }
}

@Composable
fun MoleculeCardGrid(
  cards: List<ContentSlot>,
  columns: Int = 3,
  gap: Dp = LocalTokens.current.gap,
) {
  require(columns in 1..6)
  val breakpoint = LocalTokens.current.width
  BoxWithConstraints {
    val actual = if (maxWidth < breakpoint) 1 else columns
    MoleculeBentoGrid(cards.mapIndexed { i, slot -> BentoItem(i.toString(), colSpan = 1, content = slot) }, columns = actual, gap = gap)
  }
}
