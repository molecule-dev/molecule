package dev.molecule
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import kotlin.math.roundToInt

data class EditorLayer(
  val id: String,
  val name: String,
  val visible: Boolean = true,
  val locked: Boolean = false,
  val opacity: Double? = null,
  val blendMode: String? = null,
  val thumbnail: ContentSlot? = null,
)

fun moveLayer(
  layers: List<EditorLayer>,
  from: Int,
  to: Int,
): List<EditorLayer> {
  if (layers.isEmpty()) return layers
  val a = from.coerceIn(layers.indices)
  val b = to.coerceIn(layers.indices)
  if (a == b) return layers
  return layers.toMutableList().apply { add(b, removeAt(a)) }
}

@Composable
fun MoleculeLayerPanel(
  layers: List<EditorLayer>,
  activeId: String?,
  onSelect: (String) -> Unit,
  onRename: (String, String) -> Unit,
  onVisibility: (String) -> Unit,
  onLock: (String) -> Unit,
  onReorder: (List<EditorLayer>) -> Unit,
) {
  var editing by remember { mutableStateOf<String?>(null) }
  val rename = t("layerPanel.renameInput", "Rename layer")
  val label = t("layerPanel.label", "Layers")
  LaunchedEffect(layers) { if (layers.none { it.id == editing && !it.locked }) editing = null }
  Column(Modifier.semantics { contentDescription = label }) {
    MoleculeReorderableList(
      layers.map { ReorderableItem(it.id, it, it.locked) },
      { rows -> onReorder(rows.map { it.data }) },
    ) { row, _ ->
      val layer = row.data
      val id = layer.id
      val visible = if (layer.visible) t("layerPanel.hide", "Hide layer") else t("layerPanel.show", "Show layer")
      val lock = if (layer.locked) t("layerPanel.unlock", "Unlock layer") else t("layerPanel.lock", "Lock layer")
      Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
        IconButton({
          onVisibility(id)
        }, Modifier.semantics { contentDescription = "$visible, ${layer.name}" }) { Text(if (layer.visible) "◉" else "○") }
        IconButton(
          { onLock(id) },
          Modifier.semantics { contentDescription = "$lock, ${layer.name}" },
        ) { Text(if (layer.locked) "🔒" else "🔓") }
        layer.thumbnail?.invoke()
        if (editing == id && !layer.locked) {
          var draft by remember { mutableStateOf(layer.name) }
          val focus = remember { FocusRequester() }
          var focused by remember { mutableStateOf(false) }

          fun commit() {
            if (editing != id) return
            editing = null
            val name = draft.trim()
            if (name.isNotEmpty() && name != layer.name) onRename(id, name)
          }
          OutlinedTextField(
            draft,
            { draft = it },
            Modifier
              .weight(1f)
              .focusRequester(focus)
              .onFocusChanged {
                if (it.isFocused) {
                  focused = true
                } else if (focused) {
                  commit()
                }
              }.semantics { contentDescription = rename }
              .onPreviewKeyEvent {
                if (it.type != KeyEventType.KeyDown) {
                  false
                } else {
                  when (it.key) {
                    Key.Escape -> {
                      editing = null
                      true
                    }
                    Key.Enter -> {
                      commit()
                      true
                    }
                    else -> false
                  }
                }
              },
            singleLine = true,
            keyboardActions = KeyboardActions(onDone = { commit() }),
          )
          LaunchedEffect(Unit) { focus.requestFocus() }
        } else {
          Column(
            Modifier
              .weight(1f)
              .semantics { selected = id == activeId }
              .onPreviewKeyEvent {
                if (layer.locked || !it.isAltPressed || it.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                val delta =
                  when (it.key) {
                    Key.DirectionUp -> -1
                    Key.DirectionDown -> 1
                    else -> return@onPreviewKeyEvent false
                  }
                val from = layers.indexOfFirst { item -> item.id == id }
                if (from + delta in layers.indices) onReorder(moveLayer(layers, from, from + delta))
                true
              }.combinedClickable(onClick = { onSelect(id) }, onDoubleClick = if (layer.locked) null else ({ editing = id })),
          ) {
            Text(layer.name, style = if (id == activeId) MaterialTheme.typography.titleSmall else MaterialTheme.typography.bodyMedium)
            val opacity = layer.opacity?.takeUnless { it.isNaN() }?.let { "${(it.coerceIn(0.0,1.0) * 100).roundToInt()}%" }
            val meta = listOfNotNull(layer.blendMode?.takeIf { it.isNotBlank() }, opacity).joinToString(" · ")
            if (meta.isNotEmpty()) Text(meta, style = MaterialTheme.typography.labelSmall)
          }
          if (!layer.locked) {
            IconButton(
              { editing = id },
              Modifier.semantics { contentDescription = "$rename, ${layer.name}" },
            ) { Text("✎") }
          }
        }
      }
    }
  }
}
