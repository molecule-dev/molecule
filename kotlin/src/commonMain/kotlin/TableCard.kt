package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics

@Composable
fun MoleculeTableFooter(
  left: (@Composable () -> Unit)? = null,
  right: (@Composable () -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  Row(
    modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Box(Modifier.weight(1f)) { left?.invoke() }
    right?.invoke()
  }
}

@Composable
fun MoleculeTableToolbar(
  left: (@Composable () -> Unit)? = null,
  right: (@Composable () -> Unit)? = null,
  below: (@Composable () -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    MoleculeTableFooter(left, right)
    below?.invoke()
  }
}

@Composable
fun MoleculeTableEmpty(content: @Composable () -> Unit) {
  Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { content() }
}

@Composable
fun MoleculeRowWithActions(
  modifier: Modifier = Modifier,
  isSelected: Boolean = false,
  onClick: (() -> Unit)? = null,
  actions: (@Composable () -> Unit)? = null,
  cells: @Composable RowScope.() -> Unit,
) {
  val click = if (onClick == null) Modifier else Modifier.clickable(onClick = onClick)
  Row(
    modifier.fillMaxWidth().then(click).semantics(mergeDescendants = true) {
      selected = isSelected
    },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
  ) {
    cells()
    actions?.invoke()
  }
}

@Composable
fun <T> MoleculeDataTableCard(
  columns: List<TableColumn<T>>,
  rows: List<T>,
  rowKey: (T) -> String,
  title: String? = null,
  titleAction: (@Composable () -> Unit)? = null,
  loading: Boolean = false,
  emptyMessage: String? = null,
  onRowClick: ((T) -> Unit)? = null,
) {
  val visible = columns.filter { it.visible }
  MoleculeCard {
    if (title != null ||
      titleAction != null
    ) {
      MoleculeTableToolbar(left = {
        if (title !=
          null
        ) {
          Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
        }
      }, right = titleAction)
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
      visible.forEach { column -> Text(column.header, Modifier.weight(column.weight).semantics { heading() }, textAlign = column.align) }
    }
    when {
      loading -> LinearProgressIndicator(Modifier.fillMaxWidth())
      rows.isEmpty() -> MoleculeTableEmpty { Text(emptyMessage ?: t("dataTable.empty", "No results")) }
      else ->
        rows.forEach { row ->
          key(rowKey(row)) {
            MoleculeRowWithActions(onClick = onRowClick?.let { callback -> { callback(row) } }) {
              visible.forEach { column ->
                Box(Modifier.weight(column.weight)) {
                  if (column.cell !=
                    null
                  ) {
                    column.cell.invoke(row)
                  } else {
                    Text(column.text(row), Modifier.fillMaxWidth(), textAlign = column.align)
                  }
                }
              }
            }
          }
        }
    }
  }
}
