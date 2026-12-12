package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class DataTableTest {
  private data class Item(
    val name: String,
    val score: Int,
  )

  private val data = listOf(Item("Rae", 11), Item("Lee", 3), Item("Kai", 11), Item("Dee", 1))
  private val columns =
    listOf(
      TableColumn<Item>("name", "Name", { it.name }),
      TableColumn("score", "Score", { it.score.toString() }, compareBy<Item> { it.score }),
    )

  @Test fun numericMultiSortAndPagingKeepOriginalRowIndices() {
    val events = mutableListOf<Int>()
    val registry = Registry()
    registry.bond(dataTableKey, ComposeTables)
    val table =
      registry.getProvider(dataTableKey).createTable(
        TableOptions(data, columns, pageSize = 2, multiSort = true, onClick = {
          _,
          index,
          ->
          events.add(index)
        }),
      )
    table.sort("score", true)
    table.sort("name", false)
    assertEquals(listOf(2, 0), table.rows.map { it.index })
    table.click(table.rows.first().index)
    assertEquals(listOf(2), events)
    table.page(18)
    assertEquals(TablePage(1, 2, 2, 4), table.pagination)
    assertEquals(listOf(1, 3), table.rows.map { it.index })
    table.resize(1)
    assertEquals(2, table.pagination.page)
    table.filter("name", "EE")
    assertEquals(0, table.pagination.page)
    assertEquals(2, table.pagination.totalRows)
    table.selectAll()
    assertEquals(listOf("Lee", "Dee"), table.selectedRows.map { it.name })
    table.deselect(1)
    table.toggle(3)
    assertTrue(table.selectedRows.isEmpty())
    table.removeFilter("name")
    table.clearSort()
    assertEquals(0, table.rows.first().index)
    table.destroy()
    assertEquals(0, table.total)
    assertTrue(table.columns.isEmpty())
  }

  @Test fun dataReplacementResetsSelectionAndColumnEditsDiscardStaleFilters() {
    var updates = 0
    val table = ComposeTables.createTable(TableOptions(data, columns, multiSelection = false, onChange = { updates++ }))
    table.select(1)
    table.select(3)
    assertEquals(setOf(3), table.selectedIndices)
    table.filter("name", "none")
    assertEquals(0, table.pagination.pageCount)
    table.sort("name", true)
    table.replaceColumns(columns.drop(1))
    assertTrue(table.filters.isEmpty())
    assertTrue(table.sorting.isEmpty())
    assertEquals(data, table.rows.map { it.value })
    table.replaceData(data.take(1))
    assertTrue(table.selectedRows.isEmpty())
    assertEquals(6, updates)
  }
}
