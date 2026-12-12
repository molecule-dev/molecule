package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics

data class BreadcrumbItem(
  val label: String,
  val to: String? = null,
  val icon: (@Composable () -> Unit)? = null,
)

@Composable
fun MoleculeBreadcrumb(
  items: List<BreadcrumbItem>,
  modifier: Modifier = Modifier,
  separator: @Composable () -> Unit = { Text("›") },
  onNavigate: (String) -> Unit,
) {
  val label = t("breadcrumb.aria.breadcrumb", "Breadcrumb")
  Row(
    modifier.horizontalScroll(rememberScrollState()).semantics {
      contentDescription = label
    },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
  ) {
    items.forEachIndexed { index, item ->
      if (index > 0) separator()
      val last = index == items.lastIndex
      val target = item.to
      val action = if (!last && target != null) Modifier.clickable(role = Role.Button) { onNavigate(target) } else Modifier
      Row(action.semantics(mergeDescendants = true) { selected = last }, verticalAlignment = Alignment.CenterVertically) {
        item.icon?.invoke()
        Text(item.label, color = if (last || target == null) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.primary)
      }
    }
  }
}

data class ChecklistItem(
  val id: String,
  val label: String,
  val completed: Boolean,
  val description: String? = null,
  val disabled: Boolean = false,
)

@Composable
fun MoleculeChecklist(
  items: List<ChecklistItem>,
  modifier: Modifier = Modifier,
  title: String? = null,
  showProgress: Boolean = true,
  onToggle: (String, Boolean) -> Unit,
) {
  Column(modifier, verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    if (title != null) Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
    if (showProgress) {
      val done = items.count { it.completed }
      Text(t("checklist.progress", "{{done}} of {{total}} complete", mapOf("done" to done.toString(), "total" to items.size.toString())))
      LinearProgressIndicator(progress = { done.toFloat() / items.size.coerceAtLeast(1) }, modifier = Modifier.fillMaxWidth())
    }
    items.forEach { item ->
      Row(
        Modifier.fillMaxWidth().toggleable(item.completed, enabled = !item.disabled, role = Role.Checkbox) {
          onToggle(item.id, it)
        },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
      ) {
        Checkbox(item.completed, onCheckedChange = null, enabled = !item.disabled)
        Column {
          Text(item.label)
          item.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        }
      }
    }
  }
}

@Composable
fun MoleculeCollapsibleSection(
  title: String,
  modifier: Modifier = Modifier,
  expanded: Boolean? = null,
  defaultExpanded: Boolean = false,
  onExpandedChange: (Boolean) -> Unit = {},
  badge: (@Composable () -> Unit)? = null,
  actions: (@Composable () -> Unit)? = null,
  level: Int = 3,
  content: @Composable () -> Unit,
) {
  var local by rememberSaveable { mutableStateOf(defaultExpanded) }
  val visible = expanded ?: local
  val typography = MaterialTheme.typography
  val style =
    when (level) {
      2 -> typography.headlineMedium
      3 -> typography.headlineSmall
      4 -> typography.titleLarge
      5 -> typography.titleMedium
      6 -> typography.titleSmall
      else -> error("Unsupported heading level")
    }
  Column(modifier, verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Row(
        Modifier
          .weight(1f)
          .toggleable(visible, role = Role.Button) {
            if (expanded == null) local = it
            onExpandedChange(it)
          }.semantics { heading() },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
      ) {
        Text(if (visible) "▾" else "▸")
        Text(title, style = style)
        badge?.invoke()
      }
      actions?.invoke()
    }
    if (visible) content()
  }
}

@Composable
fun <T> MoleculeShowMore(
  items: List<T>,
  modifier: Modifier = Modifier,
  initialCount: Int = 3,
  moreKey: String = "showMore.more",
  lessKey: String = "showMore.less",
  content: @Composable (T) -> Unit,
) {
  require(initialCount >= 0)
  var expanded by rememberSaveable { mutableStateOf(false) }
  val remaining = items.size - initialCount
  Column(modifier) {
    (if (expanded) items else items.take(initialCount)).forEach { content(it) }
    if (remaining > 0) {
      TextButton({ expanded = !expanded }) {
        Text(if (expanded) t(lessKey, "Show less") else t(moreKey, "Show {{remaining}} more", mapOf("remaining" to remaining.toString())))
      }
    }
  }
}
