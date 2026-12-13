package dev.molecule

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics

/** One-based page numbers. A null element represents a collapsed range. */
fun pageWindow(
  page: Int,
  totalPages: Int,
): List<Int?> =
  buildList {
    if (totalPages <= 5) {
      addAll(1..totalPages)
      return@buildList
    }
    add(1)
    if (page > 3) add(null)
    addAll(maxOf(2, page - 1)..minOf(totalPages - 1, page + 1))
    if (page < totalPages - 2) add(null)
    add(totalPages)
  }

data class SortOption<T>(
  val value: T,
  val label: String,
)

@Composable
fun <T> MoleculeSortPicker(
  value: T,
  options: List<SortOption<T>>,
  onChange: (T) -> Unit,
  modifier: Modifier = Modifier,
  label: String? = null,
  description: String? = null,
  above: Boolean = false,
) {
  val title = label ?: t("sort.label", "Sort by")
  val picker: @Composable () -> Unit = {
    var expanded by remember { mutableStateOf(false) }
    Box {
      TextButton(onClick = {
        expanded = true
      }, enabled = options.isNotEmpty(), modifier = Modifier.semantics { contentDescription = description ?: title }) {
        Text(options.firstOrNull { it.value == value }?.label.orEmpty())
      }
      DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
        options.forEach { option ->
          DropdownMenuItem(
            text = { Text(option.label) },
            onClick = {
              expanded = false
              onChange(option.value)
            },
            modifier =
              Modifier.semantics {
                selected =
                  option.value == value
              },
          )
        }
      }
    }
  }
  if (above) {
    Column(modifier) {
      Text(title)
      picker()
    }
  } else {
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
      Text(title)
      picker()
    }
  }
}

@Composable
fun MoleculePaginationBar(
  page: Int,
  totalPages: Int,
  pageSize: Int,
  total: Int,
  onPageChange: (Int) -> Unit,
  modifier: Modifier = Modifier,
  onPageSizeChange: ((Int) -> Unit)? = null,
  pageSizeOptions: List<Int> = emptyList(),
  showingKey: String = "pagination.showing",
  showingDefault: String = "Showing {{start}} to {{end}} of {{total}} items",
) {
  require(pageSize > 0 && total >= 0 && page in 1..totalPages.coerceAtLeast(1))
  val start = if (total == 0) 0L else (page - 1) * pageSize.toLong() + 1
  val end = minOf(page * pageSize.toLong(), total.toLong())
  val summary = t(showingKey, showingDefault, mapOf("start" to start.toString(), "end" to end.toString(), "total" to total.toString()))
  Column(modifier) {
    Text(summary)
    Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
      TextButton(onClick = { onPageChange(page - 1) }, enabled = page > 1) { Text(t("pagination.previous", "Previous page")) }
      pageWindow(page, totalPages).forEach { number ->
        when (number) {
          null -> Text("…")
          page -> Button({ onPageChange(number) }, modifier = Modifier.semantics { selected = true }) { Text(number.toString()) }
          else -> TextButton({ onPageChange(number) }) { Text(number.toString()) }
        }
      }
      TextButton(onClick = { onPageChange(page + 1) }, enabled = page < totalPages) { Text(t("pagination.next", "Next page")) }
    }
    if (pageSizeOptions.isNotEmpty() && onPageSizeChange != null) {
      MoleculeSortPicker(
        pageSize,
        pageSizeOptions.map {
          SortOption(it, it.toString())
        },
        onPageSizeChange,
        label = t("pagination.pageSize", "Page size"),
      )
    }
  }
}

data class FilterTab(
  val id: String,
  val label: String,
  val count: Int? = null,
  val disabled: Boolean = false,
  val icon: (@Composable () -> Unit)? = null,
)

@Composable
fun MoleculeTabFilter(
  tabs: List<FilterTab>,
  activeId: String,
  onChange: (String) -> Unit,
  modifier: Modifier = Modifier,
  defaultTab: FilterTab? = null,
  scrollable: Boolean = true,
  filled: Boolean = true,
) {
  val visible = if (defaultTab == null) tabs else listOf(defaultTab) + tabs.filterNot { it.id == defaultTab.id }
  Row(
    if (scrollable) modifier.horizontalScroll(rememberScrollState()) else modifier,
    horizontalArrangement =
      Arrangement.spacedBy(LocalTokens.current.gap / 2),
  ) {
    visible.forEach { tab ->
      val text = tab.label + (tab.count?.let { " ($it)" } ?: "")
      val active = tab.id == activeId
      if (filled) {
        FilterChip(
          selected = active,
          onClick = { onChange(tab.id) },
          enabled = !tab.disabled,
          label = { Text(text) },
          leadingIcon = tab.icon,
        )
      } else {
        TextButton(onClick = { onChange(tab.id) }, enabled = !tab.disabled, modifier = Modifier.semantics { selected = active }) {
          tab.icon?.invoke()
          Text(text, style = if (active) MaterialTheme.typography.titleSmall else MaterialTheme.typography.bodyMedium)
        }
      }
    }
  }
}

data class BulkAction(
  val id: String,
  val label: String,
  val onClick: () -> Unit,
  val disabled: Boolean = false,
  val destructive: Boolean = false,
  val icon: (@Composable () -> Unit)? = null,
)

enum class BulkToolbarPosition { StickyBottom, StickyTop, Inline }

/** Use in a Scaffold topBar or bottomBar for sticky placement, or inline above the table. */
@Composable
fun MoleculeBulkActionToolbar(
  count: Int,
  actions: List<BulkAction>,
  modifier: Modifier = Modifier,
  onClearSelection: (() -> Unit)? = null,
  position: BulkToolbarPosition = BulkToolbarPosition.StickyBottom,
) {
  if (count <= 0) return
  val title = t("bulkActions.aria.toolbar", "Bulk actions")
  Row(
    modifier.horizontalScroll(rememberScrollState()).semantics { contentDescription = title },
    horizontalArrangement =
      Arrangement.spacedBy(LocalTokens.current.gap / 2),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(t("bulkActions.selected", "{{count}} selected", mapOf("count" to count.toString())))
    actions.forEach { action ->
      if (action.destructive) {
        val colors =
          ButtonDefaults.buttonColors(
            containerColor = MaterialTheme.colorScheme.error,
            contentColor = MaterialTheme.colorScheme.onError,
          )
        Button(action.onClick, enabled = !action.disabled, colors = colors) {
          action.icon?.invoke()
          if (action.label.isNotEmpty()) Text(action.label)
        }
      } else {
        TextButton(action.onClick, enabled = !action.disabled) {
          action.icon?.invoke()
          if (action.label.isNotEmpty()) Text(action.label)
        }
      }
    }
    if (onClearSelection != null) TextButton(onClearSelection) { Text(t("bulkActions.clear", "Clear")) }
  }
}
