package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Dp

data class FilterOption<T>(
  val value: T,
  val label: String,
)

enum class FilterKind { Text, Select, Multi, DateRange }

data class FilterField(
  val id: String,
  val label: String,
  val kind: FilterKind,
  val options: List<FilterOption<String>> = emptyList(),
  val placeholder: String? = null,
)

sealed interface FilterValue {
  data class Single(
    val value: String,
  ) : FilterValue

  data class Multiple(
    val values: List<String>,
  ) : FilterValue

  data class Dates(
    val from: String = "",
    val to: String = "",
  ) : FilterValue
}

@Composable
fun MoleculeFilterBar(
  fields: List<FilterField>,
  values: Map<String, FilterValue>,
  onChange: (Map<String, FilterValue>) -> Unit,
  onClear: (() -> Unit)? = null,
  showLabels: Boolean = false,
  trailing: ContentSlot? = null,
) {
  val tokens = LocalTokens.current
  val gap = tokens.gap / 2
  FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap), verticalArrangement = Arrangement.spacedBy(gap)) {
    fields.forEach { field ->
      key(field.id) {
        val current = values[field.id]
        val text = (current as? FilterValue.Single)?.value.orEmpty()

        fun set(value: FilterValue) = onChange(values + (field.id to value))
        Column(Modifier.widthIn(max = tokens.width)) {
          if (showLabels) Text(field.label)
          when (field.kind) {
            FilterKind.Text ->
              OutlinedTextField(text, {
                set(FilterValue.Single(it))
              }, Modifier.semantics { contentDescription = field.label }, singleLine = true, placeholder = {
                Text(field.placeholder ?: field.label)
              })
            FilterKind.Select ->
              MoleculeSelect(field.options.firstOrNull { it.value == text }?.label ?: field.label, field.options.map { it.label }) {
                set(FilterValue.Single(field.options[it].value))
              }
            FilterKind.Multi -> {
              val chosen = (current as? FilterValue.Multiple)?.values.orEmpty()

              fun parse(input: String) = input.split(',').map { it.trim() }.filter { it.isNotEmpty() }
              var raw by remember { mutableStateOf(chosen.joinToString(", ")) }
              val displayed = if (parse(raw) == chosen) raw else chosen.joinToString(", ")
              androidx.compose.runtime.SideEffect { if (raw != displayed) raw = displayed }
              OutlinedTextField(displayed, {
                raw = it
                set(FilterValue.Multiple(parse(it)))
              }, Modifier.semantics { contentDescription = field.label }, singleLine = true, placeholder = {
                Text(field.placeholder ?: field.label)
              })
              FlowRow(horizontalArrangement = Arrangement.spacedBy(gap)) {
                field.options.forEach { option ->
                  val active = option.value in chosen
                  FilterChip(
                    active,
                    { set(FilterValue.Multiple(if (active) chosen - option.value else chosen + option.value)) },
                    { Text(option.label) },
                  )
                }
              }
            }
            FilterKind.DateRange -> {
              val dates = current as? FilterValue.Dates ?: FilterValue.Dates()
              val vars = mapOf("label" to field.label)
              Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
                OutlinedTextField(dates.from, {
                  set(dates.copy(from = it))
                }, Modifier.weight(1f), singleLine = true, label = { Text(t("filterBar.from", "{{label}} from", vars)) })
                OutlinedTextField(dates.to, {
                  set(dates.copy(to = it))
                }, Modifier.weight(1f), singleLine = true, label = { Text(t("filterBar.to", "{{label}} to", vars)) })
              }
            }
          }
        }
      }
    }
    if (onClear != null) TextButton(onClear) { Text(t("filterBar.clear", "Clear filters")) }
    trailing?.invoke()
  }
}

@Composable
fun <T> MoleculeSegmentedControl(
  options: List<FilterOption<T>>,
  value: T,
  onChange: (T) -> Unit,
) {
  FlowRow(Modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    for (option in options) FilterChip(option.value == value, { onChange(option.value) }, { Text(option.label) })
  }
}

@Composable
fun MoleculeFilterPill(
  label: String,
  active: Boolean = false,
  hideChevron: Boolean = false,
  leadingIcon: ContentSlot? = null,
  alignEnd: Boolean = false,
  panel: ContentSlot? = null,
) {
  var expanded by remember { mutableStateOf(false) }
  val state = if (expanded) t("filter.expanded", "Expanded") else t("filter.collapsed", "Collapsed")
  Box(contentAlignment = if (alignEnd) Alignment.TopEnd else Alignment.TopStart) {
    FilterChip(
      active || expanded,
      {
        expanded = !expanded
      },
      { Text(label) },
      modifier = Modifier.semantics { stateDescription = state },
      leadingIcon = leadingIcon,
      trailingIcon =
        if (hideChevron) {
          null
        } else {
          { Text(if (expanded) "▴" else "▾") }
        },
    )
    if (panel != null) {
      DropdownMenu(expanded, { expanded = false }) {
        Column(
          Modifier.padding(LocalTokens.current.gap),
          horizontalAlignment = if (alignEnd) Alignment.End else Alignment.Start,
        ) { panel() }
      }
    }
  }
}

@Composable
fun MoleculeFacetedSearchBar(
  topOffset: Dp = LocalTokens.current.control,
  content: ContentSlot,
) {
  val gap = LocalTokens.current.gap
  androidx.compose.material3.Surface(Modifier.fillMaxWidth().padding(top = topOffset)) {
    FlowRow(Modifier.padding(horizontal = gap, vertical = gap / 2), horizontalArrangement = Arrangement.spacedBy(gap)) {
      content()
    }
  }
}
