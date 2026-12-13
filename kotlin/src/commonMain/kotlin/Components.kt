package dev.molecule

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Snackbar
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics

@Composable
fun MoleculeCard(content: @Composable ColumnScope.() -> Unit) {
  val gap = LocalTokens.current.gap
  Card {
    Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap), content = content)
  }
}

@Composable
fun MoleculeModal(
  title: String,
  confirm: String,
  cancel: String,
  onConfirm: () -> Unit,
  onDismiss: () -> Unit,
  content: @Composable () -> Unit,
) {
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text(title) },
    text = content,
    confirmButton = { TextButton(onClick = onConfirm) { Text(confirm) } },
    dismissButton = { TextButton(onClick = onDismiss) { Text(cancel) } },
  )
}

@Composable
fun MoleculeToast(
  message: String,
  action: String,
  dismiss: () -> Unit,
) {
  Snackbar(
    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    action = { TextButton(onClick = dismiss) { Text(action) } },
  ) { Text(message) }
}

@Composable
fun MoleculeTable(
  headers: List<String>,
  rows: List<List<String>>,
) {
  require(headers.isNotEmpty() && rows.all { it.size == headers.size })
  var sort by remember(headers) { mutableStateOf<Pair<Int, Boolean>?>(null) }
  val ordered =
    remember(rows, sort) {
      sort?.let { (index, ascending) ->
        val comparator = compareBy<List<String>> { it[index].lowercase() }
        rows.sortedWith(if (ascending) comparator else comparator.reversed())
      } ?: rows
    }
  Column(Modifier.fillMaxWidth()) {
    Row {
      headers.forEachIndexed { index, label ->
        val selected = sort?.first == index
        val ascending = sort?.second == true
        TextButton(
          onClick = { sort = index to (!selected || !ascending) },
          modifier = Modifier.weight(1f).semantics { heading() },
        ) {
          Text(
            label +
              if (!selected) {
                ""
              } else if (ascending) {
                " ↑"
              } else {
                " ↓"
              },
          )
        }
      }
    }
    ordered.forEach { row ->
      Row {
        row.forEach { Text(it, Modifier.weight(1f).padding(LocalTokens.current.gap)) }
      }
    }
  }
}

@Composable
fun MoleculeTabs(
  labels: List<String>,
  selected: Int,
  select: (Int) -> Unit,
) {
  require(selected in labels.indices)
  Row(Modifier.horizontalScroll(rememberScrollState())) {
    labels.forEachIndexed { index, label ->
      Tab(selected == index, onClick = { select(index) }, text = { Text(label) })
    }
  }
}

@Composable
fun MoleculeSelect(
  label: String,
  options: List<String>,
  select: (Int) -> Unit,
) {
  var expanded by remember { mutableStateOf(false) }
  Box {
    TextButton(onClick = { expanded = true }, enabled = options.isNotEmpty()) { Text(label) }
    DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
      options.forEachIndexed { index, text ->
        DropdownMenuItem(text = { Text(text) }, onClick = {
          expanded = false
          select(index)
        })
      }
    }
  }
}

@Composable
fun MoleculeUserMenu(
  account: Account,
  settings: () -> Unit,
  logout: () -> Unit,
) {
  MoleculeSelect(account.name.ifBlank { account.email }, listOf(t("settings.title", "Settings"), t("settings.signOutDevice"))) {
    if (it == 0) settings() else logout()
  }
}
