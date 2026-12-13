package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics

data class EditorTool(
  val id: String,
  val label: String,
  val icon: ContentSlot? = null,
)

@Composable
fun MoleculeDrawingToolbar(
  tools: List<EditorTool>,
  selectedId: String,
  onSelect: (String) -> Unit,
  vertical: Boolean = false,
  extras: ContentSlot? = null,
) {
  val label = t("drawingToolbar.label", "Drawing tools")
  val gap = LocalTokens.current.gap / 2
  FlowRow(
    Modifier.semantics {
      contentDescription = label
    },
    maxItemsInEachRow = if (vertical) 1 else Int.MAX_VALUE,
    horizontalArrangement =
      Arrangement.spacedBy(
        gap,
      ),
    verticalArrangement = Arrangement.spacedBy(gap),
  ) {
    tools.forEach { item ->
      FilterChip(item.id == selectedId, { onSelect(item.id) }, {
        if (item.icon ==
          null
        ) {
          Text(item.label)
        } else {
          item.icon.invoke()
        }
      }, modifier = Modifier.semantics { contentDescription = item.label })
    }
    extras?.invoke()
  }
}

enum class ActionVariant { Solid, Outline, Ghost, Link }

data class EditorAction(
  val action: MenuAction,
  val variant: ActionVariant = ActionVariant.Ghost,
  val tone: Tone = Tone.Primary,
)

@Composable
private fun EditorButton(
  item: EditorAction,
  navigate: (String) -> Unit,
) {
  val action = item.action
  val color = LocalTokens.current.color(item.tone.key)
  val enabled = !action.disabled && (action.href != null || action.onClick != null)
  val click: () -> Unit = {
    if (enabled) {
      if (action.href != null) navigate(action.href) else action.onClick?.invoke()
    }
  }
  val content: ContentSlot = {
    action.icon?.invoke()
    Text(action.label)
  }
  when (item.variant) {
    ActionVariant.Solid -> Button(click, enabled = enabled, colors = ButtonDefaults.buttonColors(containerColor = color)) { content() }
    ActionVariant.Outline ->
      OutlinedButton(click, enabled = enabled, colors = ButtonDefaults.outlinedButtonColors(contentColor = color)) {
        content()
      }
    ActionVariant.Ghost, ActionVariant.Link ->
      TextButton(
        click,
        enabled = enabled,
        colors = ButtonDefaults.textButtonColors(contentColor = color),
      ) {
        content()
      }
  }
}

@Composable
fun MoleculeEditorToolbar(
  title: String,
  navigate: (String) -> Unit,
  primary: List<EditorAction> = emptyList(),
  secondary: List<EditorAction> = emptyList(),
  leading: ContentSlot? = null,
  badge: ContentSlot? = null,
) {
  val gap = LocalTokens.current.gap / 2
  Surface(Modifier.fillMaxWidth()) {
    FlowRow(Modifier.padding(gap), horizontalArrangement = Arrangement.spacedBy(gap), itemVerticalAlignment = Alignment.CenterVertically) {
      leading?.invoke()
      Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
      badge?.invoke()
      primary.forEach { EditorButton(it, navigate) }
      if (primary.isNotEmpty() && secondary.isNotEmpty()) Text("·")
      secondary.forEach { EditorButton(it, navigate) }
    }
  }
}

@Composable
fun MoleculeEditorLayout(
  topBar: ContentSlot,
  sidePanel: ContentSlot? = null,
  panelOnLeft: Boolean = false,
  panelOpen: Boolean = true,
  canvas: ContentSlot,
) {
  Column(Modifier.fillMaxSize()) {
    topBar()
    Row(Modifier.fillMaxWidth().weight(1f)) {
      val panel: ContentSlot = {
        if (panelOpen && sidePanel != null) Box(Modifier.widthIn(max = LocalTokens.current.width)) { sidePanel() }
      }
      if (panelOnLeft) panel()
      Box(Modifier.weight(1f)) { canvas() }
      if (!panelOnLeft) panel()
    }
  }
}
