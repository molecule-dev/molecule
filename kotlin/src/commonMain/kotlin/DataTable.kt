package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign

enum class ColumnPin { Start, End }

data class TableColumn<T>(
  val id: String,
  val header: String,
  val text: (T) -> String,
  val comparator: Comparator<T> = compareBy { text(it).lowercase() },
  val matches: (T, String) -> Boolean = { item, query -> text(item).contains(query, true) },
  val sortable: Boolean = true,
  val filterable: Boolean = true,
  val visible: Boolean = true,
  val pin: ColumnPin? = null,
  val weight: Float = 1f,
  val align: TextAlign = TextAlign.Start,
  val cell: (@Composable (T) -> Unit)? = null,
) {
  init {
    require(id.isNotBlank() && weight > 0)
  }
}

data class TableSort(
  val column: String,
  val descending: Boolean = false,
)

data class TablePage(
  val page: Int,
  val pageSize: Int,
  val pageCount: Int,
  val totalRows: Int,
)

data class TableOptions<T>(
  val data: List<T>,
  val columns: List<TableColumn<T>>,
  val initialPage: Int = 0,
  val pageSize: Int? = null,
  val pageSizes: List<Int> = emptyList(),
  val sorting: List<TableSort> = emptyList(),
  val multiSort: Boolean = false,
  val filters: Map<String, String> = emptyMap(),
  val initialSelection: Set<Int> = emptySet(),
  val multiSelection: Boolean = true,
  val onClick: ((T, Int) -> Unit)? = null,
  val onChange: ((DataTable<T>) -> Unit)? = null,
)

interface DataTable<T> {
  val columns: List<TableColumn<T>>
  val total: Int
  val rows: List<IndexedValue<T>>
  val filteredRows: List<IndexedValue<T>>
  val selectedRows: List<T>
  val selectedIndices: Set<Int>
  val pagination: TablePage
  val sorting: List<TableSort>
  val filters: Map<String, String>
  val pageSizes: List<Int>
  val paginated: Boolean

  fun page(index: Int)

  fun resize(size: Int)

  fun sort(
    column: String,
    descending: Boolean,
  )

  fun clearSort()

  fun filter(
    column: String,
    value: String,
  )

  fun removeFilter(column: String)

  fun clearFilters()

  fun select(index: Int)

  fun deselect(index: Int)

  fun toggle(index: Int)

  fun selectAll()

  fun clearSelection()

  fun replaceData(items: List<T>)

  fun replaceColumns(columns: List<TableColumn<T>>)

  fun click(index: Int)

  fun destroy()
}

interface DataTableProvider {
  fun <T> createTable(options: TableOptions<T>): DataTable<T>
}

val dataTableKey = Key<DataTableProvider>("data-table")

object ComposeTables : DataTableProvider {
  override fun <T> createTable(options: TableOptions<T>): DataTable<T> = LocalTable(options)
}

private class LocalTable<T>(
  options: TableOptions<T>,
) : DataTable<T> {
  private var data by mutableStateOf(options.data.toList())
  private var size by mutableStateOf(options.pageSize)
  private var offset by mutableStateOf(options.initialPage)
  private var notify = options.onChange
  private var activate = options.onClick
  private val multiple = options.multiSelection
  private val multiSort = options.multiSort
  override val pageSizes = options.pageSizes.toList()
  override val paginated get() = size != null
  override val total get() = data.size
  override var columns by mutableStateOf(options.columns.toList())
    private set
  override var sorting by mutableStateOf(options.sorting.toList())
    private set
  override var filters by mutableStateOf(options.filters.toMap())
    private set
  override var selectedIndices by mutableStateOf(options.initialSelection.toSet())
    private set
  override val selectedRows get() = selectedIndices.sorted().map { data[it] }
  override val filteredRows get() =
    data.withIndex().filter { row ->
      columns.all { column -> !column.filterable || filters[column.id]?.let { column.matches(row.value, it) } != false }
    }

  private fun count(n: Int) = if (n == 0) 0 else (n - 1) / (size ?: n) + 1

  override val pagination get(): TablePage {
    val n = filteredRows.size
    return TablePage(offset, size ?: n.coerceAtLeast(1), count(n), n)
  }
  override val rows get(): List<IndexedValue<T>> {
    val comparators =
      sorting.mapNotNull { order ->
        columns.firstOrNull { it.sortable && it.id == order.column }?.comparator?.let { if (order.descending) it.reversed() else it }
      }
    val sorted =
      if (comparators.isEmpty()) {
        filteredRows
      } else {
        filteredRows.sortedWith { a, b ->
          for (compare in comparators) {
            val result = compare.compare(a.value, b.value)
            if (result != 0) return@sortedWith result
          }
          0
        }
      }
    return size?.let { sorted.drop(offset * it).take(it) } ?: sorted
  }

  init {
    require(options.pageSize == null || options.pageSize > 0)
    require(pageSizes.all { it > 0 })
    require(columns.map { it.id }.distinct().size == columns.size)
    require(selectedIndices.all { it in data.indices } && (multiple || selectedIndices.size <= 1))
    require(multiSort || sorting.size <= 1)
    clamp()
  }

  private var disposed = false

  private fun clamp() {
    offset = offset.coerceIn(0, (count(filteredRows.size) - 1).coerceAtLeast(0))
  }

  private fun changed(resetPage: Boolean = false) {
    if (disposed) return
    if (resetPage) offset = 0
    clamp()
    notify?.invoke(this)
  }

  override fun page(index: Int) {
    if (disposed) return
    offset = index
    changed()
  }

  override fun resize(size: Int) {
    if (disposed) return
    require(size > 0)
    this.size = size
    changed(resetPage = true)
  }

  override fun sort(
    column: String,
    descending: Boolean,
  ) {
    if (disposed) return
    require(columns.any { it.id == column && it.sortable })
    val next = TableSort(column, descending)
    sorting = if (multiSort) sorting.filterNot { it.column == column } + next else listOf(next)
    changed()
  }

  override fun clearSort() {
    if (disposed) return
    sorting = emptyList()
    changed()
  }

  override fun filter(
    column: String,
    value: String,
  ) {
    if (disposed) return
    require(columns.any { it.id == column && it.filterable })
    filters = filters + (column to value)
    changed(true)
  }

  override fun removeFilter(column: String) {
    if (disposed) return
    filters = filters - column
    changed(true)
  }

  override fun clearFilters() {
    if (disposed) return
    filters = emptyMap()
    changed(true)
  }

  override fun select(index: Int) {
    if (disposed) return
    require(index in data.indices)
    selectedIndices = if (multiple) selectedIndices + index else setOf(index)
    changed()
  }

  override fun deselect(index: Int) {
    if (disposed) return
    selectedIndices = selectedIndices - index
    changed()
  }

  override fun toggle(index: Int) = if (index in selectedIndices) deselect(index) else select(index)

  override fun selectAll() {
    val indices = filteredRows.map { it.index }
    selectedIndices = if (multiple) indices.toSet() else indices.take(1).toSet()
    changed()
  }

  override fun clearSelection() {
    selectedIndices = emptySet()
    changed()
  }

  override fun replaceData(items: List<T>) {
    data = items.toList()
    selectedIndices = emptySet()
    changed(true)
  }

  override fun replaceColumns(columns: List<TableColumn<T>>) {
    require(columns.map { it.id }.distinct().size == columns.size)
    this.columns = columns.toList()
    sorting = sorting.filter { sort -> columns.any { it.sortable && it.id == sort.column } }
    filters = filters.filterKeys { id -> columns.any { it.filterable && it.id == id } }
    changed()
  }

  override fun click(index: Int) {
    activate?.invoke(data[index], index)
  }

  override fun destroy() {
    disposed = true
    notify = null
    activate = null
    data = emptyList()
    columns = emptyList()
    selectedIndices = emptySet()
    sorting = emptyList()
    filters = emptyMap()
    offset = 0
  }
}

fun Registry.setDataTableProvider(provider: DataTableProvider) = bond(dataTableKey, provider)

fun Registry.hasDataTableProvider(): Boolean = isBonded(dataTableKey)

fun Registry.getDataTableProvider(): DataTableProvider = getProvider(dataTableKey)

fun <T> Registry.createDataTable(options: TableOptions<T>): DataTable<T> = getDataTableProvider().createTable(options)

@Composable
fun <T> MoleculeDataTable(
  table: DataTable<T>,
  modifier: Modifier = Modifier,
  loading: Boolean = false,
  selectable: Boolean = true,
) {
  val columns =
    table.columns.filter { it.visible }.sortedBy {
      when (it.pin) {
        ColumnPin.Start -> 0
        null -> 1
        ColumnPin.End -> 2
      }
    }
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
    Row(verticalAlignment = Alignment.CenterVertically) {
      if (selectable) {
        val label = t("dataTable.selectAll", "Select all")
        val indices = table.filteredRows.map { it.index }
        Checkbox(
          indices.isNotEmpty() && table.selectedIndices.containsAll(indices),
          { if (it)table.selectAll() else table.clearSelection() },
          Modifier.semantics {
            contentDescription =
              label
          },
          enabled = !loading && indices.isNotEmpty(),
        )
      }
      columns.forEach { column ->
        val order = table.sorting.find { it.column == column.id }
        TextButton(
          { table.sort(column.id, order?.descending == false) },
          Modifier.weight(column.weight).semantics { heading() },
          enabled =
            !loading && column.sortable,
        ) {
          Text(
            column.header +
              when (order?.descending) {
                true -> " ↓"
                false -> " ↑"
                null -> ""
              },
          )
        }
      }
    }
    for ((index, item) in table.rows) {
      Row(Modifier.fillMaxWidth().clickable(enabled = !loading) { table.click(index) }, verticalAlignment = Alignment.CenterVertically) {
        if (selectable) {
          val label = t("dataTable.selectRow", "Select row {{index}}", mapOf("index" to (index + 1).toString()))
          Checkbox(
            index in table.selectedIndices,
            { table.toggle(index) },
            Modifier.semantics { contentDescription = label },
            enabled = !loading,
          )
        }
        for (column in columns) {
          Column(Modifier.weight(column.weight)) {
            if (column.cell !=
              null
            ) {
              column.cell.invoke(item)
            } else {
              Text(column.text(item), Modifier.fillMaxWidth(), textAlign = column.align)
            }
          }
        }
      }
    }
    if (table.paginated) {
      val page = table.pagination
      MoleculePaginationBar(page.page + 1, page.pageCount, page.pageSize, page.totalRows, {
        table.page(it - 1)
      }, onPageSizeChange = table::resize, pageSizeOptions = table.pageSizes)
    }
  }
}
