package dev.molecule
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription

@Composable
fun <T> MoleculeReorderableList(
  items: List<ReorderableItem<T>>,
  onReorder: (List<ReorderableItem<T>>) -> Unit,
  handle: ContentSlot = { Text("≡") },
  disabled: Boolean = false,
  provider: DragDropProvider = remember { DragContext() },
  renderItem: @Composable (ReorderableItem<T>, Boolean) -> Unit,
) {
  val callback by rememberUpdatedState(onReorder)
  val current by rememberUpdatedState(items)
  val sortable = remember(provider) { provider.createSortable(items) { callback(it) } }
  val bounds = remember { mutableMapOf<String, Rect>() }
  val origins = remember { mutableMapOf<String, Offset>() }
  var hovered by remember { mutableStateOf<String?>(null) }
  val gap = LocalTokens.current.gap
  val dragLabel = t("reorderableList.dragHandle", "Drag to reorder")
  val up = t("reorderableList.moveUp", "Move up")
  val down = t("reorderableList.moveDown", "Move down")
  DisposableEffect(sortable) { onDispose { sortable.close() } }
  androidx.compose.runtime.SideEffect {
    sortable.replace(items)
    sortable.disable(disabled)
  }

  fun move(
    index: Int,
    to: Int,
  ) {
    sortable.replace(current)
    val source = current.getOrNull(index) ?: return
    val target = current.getOrNull(to) ?: return
    if (sortable.begin(source.id)) sortable.drop(target.id)
  }
  Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    items.forEachIndexed { index, item ->
      key(item.id) {
        val id = item.id
        val dragging = sortable.activeId == id
        val label =
          t(
            "reorderableList.position",
            "Item {{index}} of {{total}}",
            mapOf(
              "index" to (index + 1).toString(),
              "total" to items.size.toString(),
            ),
          )
        val background = if (hovered == id) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.surface
        DisposableEffect(id) {
          onDispose {
            bounds.remove(id)
            origins.remove(id)
            if (sortable.activeId == id) sortable.cancel()
          }
        }
        Row(
          Modifier
            .fillMaxWidth()
            .background(background)
            .onGloballyPositioned {
              bounds[id] = it.boundsInRoot()
            }.semantics { stateDescription = label },
          verticalAlignment = Alignment.CenterVertically,
        ) {
          val gesture =
            if (disabled || item.locked) {
              Modifier
            } else {
              Modifier.pointerInput(id, sortable) {
                detectDragGestures(onDragStart = {
                  sortable.replace(current)
                  if (sortable.begin(id)) hovered = id
                }, onDragCancel = {
                  if (sortable.activeId == id) sortable.cancel()
                  hovered = null
                }, onDragEnd = {
                  if (sortable.activeId == id) sortable.drop(hovered)
                  hovered = null
                }) { change, _ ->
                  if (sortable.activeId == id) {
                    change.consume()
                    val point = change.position + (origins[id] ?: Offset.Zero)
                    hovered = bounds.entries.firstOrNull { point in it.value }?.key
                  }
                }
              }
            }
          androidx.compose.foundation.layout.Box(
            Modifier
              .onGloballyPositioned { origins[id] = it.positionInRoot() }
              .then(gesture)
              .semantics {
                contentDescription =
                  dragLabel
              }.padding(gap),
          ) { handle() }
          Column(Modifier.weight(1f)) { renderItem(item, dragging) }
          IconButton({
            move(index, index - 1)
          }, Modifier.semantics { contentDescription = "$up, $label" }, enabled = !disabled && !item.locked && index > 0) { Text("↑") }
          IconButton(
            {
              move(index, index + 1)
            },
            Modifier.semantics {
              contentDescription = "$down, $label"
            },
            enabled = !disabled && !item.locked && index < items.lastIndex,
          ) { Text("↓") }
        }
      }
    }
  }
}
