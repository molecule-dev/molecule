package dev.molecule
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics

data class AdminTableColumn<T>(
  val id: String,
  val title: String,
  val align: Alignment = Alignment.CenterStart,
  val render: @Composable (T) -> Unit,
)

@Composable
fun <T> MoleculeAdminTable(
  rows: List<T>,
  columns: List<AdminTableColumn<T>>,
  rowKey: (T) -> String,
  loading: Boolean = false,
  skeletonRowCount: Int = 8,
  onRowClick: ((T) -> Unit)? = null,
  bulkSelect: Boolean = false,
  selectedIds: List<String> = emptyList(),
  onSelectedIdsChange: ((List<String>) -> Unit)? = null,
  rowActions: ((T) -> List<MenuAction>)? = null,
  rowActionsLabel: ((T) -> String)? = null,
  footer: ContentSlot? = null,
) {
  require(skeletonRowCount >= 0 && columns.isNotEmpty())
  require(rows.distinctBy(rowKey).size == rows.size && columns.distinctBy { it.id }.size == columns.size)
  var internal by remember { mutableStateOf(emptyList<String>()) }
  val selected = if (onSelectedIdsChange == null) internal else selectedIds
  val tokens = LocalTokens.current
  val gap = tokens.gap / 2
  val cell = Modifier.width(tokens.width / 2).padding(gap)
  val checkCell = Modifier.width(tokens.control)
  val select = t("adminTable.aria.selectRow", "Select row")
  val actions = t("adminTable.aria.rowActions", "Row actions")
  Column(Modifier.fillMaxWidth()) {
    Column(Modifier.horizontalScroll(rememberScrollState())) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        if (bulkSelect) Text(t("adminTable.aria.selectColumn", "Select"), checkCell.semantics { heading() })
        for (column in columns) Box(cell.semantics { heading() }, contentAlignment = column.align) { Text(column.title) }
        if (rowActions !=
          null
        ) {
          Box(cell.semantics { heading() }, contentAlignment = Alignment.CenterEnd) { Text(t("adminTable.aria.actionsColumn", "Actions")) }
        }
      }
      if (loading) {
        repeat(skeletonRowCount) {
          Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
            if (bulkSelect) Box(checkCell)
            for (column in columns) LinearProgressIndicator(cell)
          }
        }
      } else {
        for (row in rows) {
          val id = rowKey(row)
          key(id) {
            val open = if (onRowClick == null) Modifier else Modifier.clickable(role = Role.Button) { onRowClick(row) }
            Row(open, verticalAlignment = Alignment.CenterVertically) {
              if (bulkSelect) {
                Checkbox(id in selected, { checked ->
                  val next = if (checked) (selected + id).distinct() else selected - id
                  if (onSelectedIdsChange == null) internal = next else onSelectedIdsChange(next)
                }, checkCell.semantics { contentDescription = select + " " + id })
              }
              for (column in columns) key(column.id) { Box(cell, contentAlignment = column.align) { column.render(row) } }
              if (rowActions != null) {
                val items = rowActions(row)
                Box(cell) { if (items.isNotEmpty()) MoleculeActionMenu(items, triggerLabel = rowActionsLabel?.invoke(row) ?: actions) }
              }
            }
          }
        }
      }
    }
    footer?.invoke()
  }
}
