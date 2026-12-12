package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics

fun safeLinkTarget(
  pathname: String,
  to: String,
): String = if (pathname == to || pathname + "/" == to) to.removeSuffix("/") + "#top" else to

@Composable
fun MoleculeSafeLink(
  pathname: String,
  to: String,
  navigate: (String) -> Unit,
  content: ContentSlot,
) {
  TextButton({ navigate(safeLinkTarget(pathname, to)) }) { content() }
}

@Composable
fun MoleculeDetailHeader(
  title: String,
  modifier: Modifier = Modifier,
  subtitle: ContentSlot? = null,
  leading: ContentSlot? = null,
  status: ContentSlot? = null,
  actions: ContentSlot? = null,
  meta: ContentSlot? = null,
  search: ContentSlot? = null,
) {
  val gap = LocalTokens.current.gap
  Surface(modifier.fillMaxWidth()) {
    Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap / 2), verticalAlignment = Alignment.CenterVertically) {
        leading?.invoke()
        Column(Modifier.weight(1f)) {
          Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineMedium)
          subtitle?.invoke()
        }
        status?.invoke()
      }
      if (search != null || actions != null) {
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
          search?.invoke()
          actions?.invoke()
        }
      }
      meta?.invoke()
    }
  }
}

/** Reserve the viewport width even when only narrow rows are in the visible range. */
@Composable
fun MoleculeDetailList(
  headerKey: Any,
  header: ContentSlot,
  modifier: Modifier = Modifier,
  sticky: Boolean = true,
  rows: LazyListScope.() -> Unit,
) {
  androidx.compose.foundation.lazy.LazyColumn(modifier.fillMaxWidth()) {
    detailHeader(headerKey, sticky, header)
    rows()
  }
}

fun LazyListScope.detailHeader(
  key: Any,
  sticky: Boolean = true,
  content: ContentSlot,
) {
  if (sticky) stickyHeader(key = key) { content() } else item(key = key) { content() }
}

@Composable
fun MoleculeListItemRow(
  title: String,
  subtitle: ContentSlot? = null,
  metadata: ContentSlot? = null,
  leading: ContentSlot? = null,
  actions: ContentSlot? = null,
  toggle: ContentSlot? = null,
  onClick: (() -> Unit)? = null,
  isSelected: Boolean = false,
  isDisabled: Boolean = false,
  compact: Boolean = false,
) {
  val gap = LocalTokens.current.gap
  val open = if (onClick == null) Modifier else Modifier.clickable(enabled = !isDisabled, role = Role.Button) { if (!isDisabled) onClick() }
  Row(
    Modifier
      .fillMaxWidth()
      .then(open)
      .semantics {
        selected = isSelected
        if (isDisabled) disabled()
      }.padding(horizontal = gap, vertical = if (compact) gap / 2 else gap),
    horizontalArrangement = Arrangement.spacedBy(gap / 2),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    leading?.invoke()
    Column(Modifier.weight(1f)) {
      Text(
        title,
        style = MaterialTheme.typography.titleSmall,
        color = if (isDisabled) MaterialTheme.colorScheme.outline else MaterialTheme.colorScheme.onSurface,
      )
      subtitle?.invoke()
      metadata?.invoke()
    }
    toggle?.invoke()
    actions?.invoke()
  }
}

data class AppointmentSlot(
  val id: String,
  val label: String,
  val metadata: ContentSlot? = null,
  val disabled: Boolean = false,
)

@Composable
fun MoleculeTimeSlotPicker(
  slots: List<AppointmentSlot>,
  selectedId: String?,
  onSelect: (AppointmentSlot) -> Unit,
  columns: Int = 1,
  title: String? = null,
) {
  require(columns in 1..4)
  require(slots.distinctBy { it.id }.size == slots.size)
  val label = title ?: t("timeSlot.aria", "Time slots")
  val gap = LocalTokens.current.gap
  Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    if (title != null) Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
    Column(Modifier.selectableGroup().semantics { contentDescription = label }, verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      for (group in slots.chunked(columns)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
          for (slot in group) {
            val checked = slot.id == selectedId
            Row(
              Modifier
                .weight(1f)
                .selectable(checked, enabled = !slot.disabled, role = Role.RadioButton) {
                  if (!slot.disabled) onSelect(slot)
                }.padding(gap / 2),
              verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement =
                Arrangement.spacedBy(gap / 2),
            ) {
              RadioButton(checked, null, enabled = !slot.disabled)
              Column {
                Text(slot.label, style = if (checked) MaterialTheme.typography.titleSmall else MaterialTheme.typography.bodyMedium)
                slot.metadata?.invoke()
              }
            }
          }
          repeat(columns - group.size) { Spacer(Modifier.weight(1f)) }
        }
      }
    }
  }
}
