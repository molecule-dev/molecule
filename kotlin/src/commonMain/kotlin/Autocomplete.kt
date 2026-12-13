package dev.molecule
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import androidx.compose.ui.input.key.Key as ComposeKey

data class SuggestionItem<T>(
  val id: String,
  val label: String,
  val data: T,
  val meta: ContentSlot? = null,
)

@Composable
fun <T> MoleculeSearchAutocomplete(
  value: String,
  onChange: (String) -> Unit,
  onSelect: (SuggestionItem<T>) -> Unit,
  onSearch: (suspend (String) -> List<SuggestionItem<T>>)? = null,
  suggestions: List<SuggestionItem<T>>? = null,
  placeholder: String? = null,
  ariaLabel: String? = null,
  debounceMs: Long = 200,
  minChars: Int = 1,
) {
  require(minChars >= 0 && debounceMs >= 0)
  var open by remember { mutableStateOf(false) }
  var active by remember(value) { mutableIntStateOf(-1) }
  var found by remember(value, minChars, onSearch != null) { mutableStateOf(emptyList<SuggestionItem<T>>()) }
  val search by rememberUpdatedState(onSearch)
  LaunchedEffect(value, debounceMs, minChars, onSearch != null) {
    if (value.length >= minChars && search != null) {
      delay(debounceMs)
      val result =
        try {
          search?.invoke(value).orEmpty()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          emptyList()
        }
      currentCoroutineContext().ensureActive()
      found = result
    }
  }
  val rows = suggestions ?: found
  val expanded = open && rows.isNotEmpty()
  val current = active.takeIf { it in rows.indices } ?: -1
  val gap = LocalTokens.current.gap
  val label = ariaLabel ?: t("search.aria.label", "Search")
  val description =
    if (expanded) {
      t(
        "search.resultsCount",
        "{{count}} results",
        mapOf("count" to rows.size.toString()),
      )
    } else {
      t("search.closed", "Closed")
    }

  fun dismiss() {
    open = false
    active = -1
  }

  fun select(item: SuggestionItem<T>) {
    onSelect(item)
    dismiss()
  }
  Column(Modifier.onFocusChanged { if (!it.hasFocus) dismiss() }.focusGroup()) {
    OutlinedTextField(
      value,
      {
        onChange(it)
        open = it.length >= minChars
        active = -1
      },
      Modifier
        .fillMaxWidth()
        .semantics { stateDescription = description }
        .onFocusChanged {
          if (it.isFocused) open = value.length >= minChars
        }.onPreviewKeyEvent { event ->
          if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
          when (event.key) {
            ComposeKey.DirectionDown, ComposeKey.DirectionUp -> {
              if (!open) {
                open = rows.isNotEmpty()
              } else if (rows.isNotEmpty()) {
                active =
                  if (event.key == ComposeKey.DirectionDown) {
                    (current + 1) % rows.size
                  } else if (current <= 0) {
                    rows.lastIndex
                  } else {
                    current - 1
                  }
              }
              true
            }
            ComposeKey.Enter ->
              if (expanded && current >= 0) {
                select(rows[current])
                true
              } else {
                false
              }
            ComposeKey.Escape -> {
              dismiss()
              true
            }
            else -> false
          }
        },
      singleLine = true,
      label = { Text(label) },
      placeholder = { Text(placeholder ?: t("search.placeholder", "Search…")) },
    )
    if (expanded) {
      val scroll = rememberScrollState()
      Column(Modifier.fillMaxWidth().heightIn(max = LocalTokens.current.control * 5).verticalScroll(scroll)) {
        rows.forEachIndexed { index, item ->
          val selected = current == index
          val requester =
            remember(item.id) {
              androidx.compose.foundation.relocation
                .BringIntoViewRequester()
            }
          LaunchedEffect(selected) { if (selected) requester.bringIntoView() }
          Surface(color = if (selected) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.surface) {
            Row(
              Modifier
                .fillMaxWidth()
                .bringIntoViewRequester(requester)
                .selectable(selected, role = Role.Button) {
                  select(item)
                }.padding(gap),
              horizontalArrangement = Arrangement.spacedBy(gap),
            ) {
              Text(item.label, Modifier.weight(1f))
              item.meta?.invoke()
            }
          }
        }
      }
    }
  }
}
