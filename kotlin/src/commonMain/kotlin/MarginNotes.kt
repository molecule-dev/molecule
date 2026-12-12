package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp

data class MarginBlock(
  val id: String,
  val noteIds: List<String> = emptyList(),
  val marked: Boolean = false,
  val content: ContentSlot,
)

data class MarginNote(
  val id: String,
  val kind: String,
  val text: String,
  val richContent: ContentSlot? = null,
)

data class NoteKind(
  val id: String,
  val label: String,
  val defaultOn: Boolean = true,
  val tapOnly: Boolean = false,
)

data class MarginRow(
  val blocks: List<MarginBlock>,
  val noteIds: List<String>,
  val notes: List<MarginNote>,
)

fun marginRows(
  blocks: List<MarginBlock>,
  notes: List<MarginNote>,
): List<MarginRow> {
  val byId = notes.associateBy { it.id }
  val placed = mutableSetOf<String>()
  var previous = emptyMap<Pair<String, String>, String>()
  val rows = mutableListOf<MarginRow>()
  var opening = emptySet<String>()
  val group = mutableListOf<MarginBlock>()
  val ids = linkedSetOf<String>()

  fun finish() {
    if (group.isEmpty()) return
    rows.add(MarginRow(group.toList(), ids.toList(), ids.filter { placed.add(it) }.map { byId.getValue(it) }))
    group.clear()
    ids.clear()
  }
  for (block in blocks) {
    val current = mutableMapOf<Pair<String, String>, String>()
    val known =
      block.noteIds
        .mapNotNull { id ->
          val note = byId[id] ?: return@mapNotNull null
          if (note.richContent != null) return@mapNotNull id
          val key = note.kind to note.text.trim()
          val canonical = previous[key] ?: id
          current.getOrPut(key) { canonical }
          canonical
        }.distinct()
    previous = current
    if (known.toSet() != opening && known.none { it in opening }) finish()
    if (group.isEmpty()) opening = known.toSet()
    ids.addAll(known)
    group.add(block.copy(noteIds = known))
  }
  finish()
  return rows
}

@Composable
fun MoleculeMarginNotes(
  blocks: List<MarginBlock>,
  notes: List<MarginNote> = emptyList(),
  kinds: List<NoteKind> = emptyList(),
  shownKinds: Set<String>? = null,
  onShownKindsChange: ((Set<String>) -> Unit)? = null,
  markLabel: String? = null,
  gutterWidth: Dp = LocalTokens.current.width / 2,
) {
  val rows = remember(blocks, notes) { marginRows(blocks, notes) }
  val byKind = kinds.associateBy { it.id }
  val byId = notes.associateBy { it.id }
  var local by remember(kinds) { mutableStateOf(kinds.filter { it.defaultOn }.map { it.id }.toSet()) }
  val shown = shownKinds ?: local

  fun visible(note: MarginNote) = note.kind !in byKind || note.kind in shown
  var pinned by remember { mutableStateOf<String?>(null) }
  val scroll = rememberLazyListState()
  val tokens = LocalTokens.current
  val gap = tokens.gap / 2
  val pinLabel = t("marginNotes.aria.pin", "Pin the notes for this section")
  val notesLabel = t("marginNotes.aria.notes", "Notes")
  val renderNotes: @Composable (List<MarginNote>) -> Unit = { section ->
    Column(Modifier.semantics { contentDescription = notesLabel }, verticalArrangement = Arrangement.spacedBy(gap)) {
      for (note in section.filter { visible(it) }) {
        Card {
          Column(Modifier.padding(gap)) {
            if (note.richContent == null) Text(note.text) else note.richContent.invoke()
          }
        }
      }
    }
  }
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(gap)) {
      for (kind in kinds) {
        FilterChip(kind.id in shown, {
          val next = if (kind.id in shown) shown - kind.id else shown + kind.id
          if (shownKinds == null) local = next
          onShownKindsChange?.invoke(next)
        }, { Text(kind.label) })
      }
    }
    BoxWithConstraints(Modifier.fillMaxWidth().weight(1f)) {
      val wide = maxWidth >= tokens.width + gutterWidth
      Column {
        LazyColumn(Modifier.fillMaxWidth().weight(1f), state = scroll) {
          items(rows, key = { it.blocks.first().id }) { row ->
            Row(Modifier.fillMaxWidth().padding(gap), horizontalArrangement = Arrangement.spacedBy(gap)) {
              Column(Modifier.weight(1f)) {
                for (block in row.blocks) {
                  if (block.marked && markLabel != null) Text(markLabel)
                  block.content()
                  if (!wide && block.noteIds.any { byId[it]?.let { note -> visible(note) } == true }) {
                    TextButton({ pinned = if (pinned == block.id) null else block.id }) { Text(pinLabel) }
                  }
                }
              }
              if (wide) Column(Modifier.width(gutterWidth)) { renderNotes(row.notes) }
            }
          }
        }
        if (!wide) {
          val pinnedBlock = rows.asSequence().flatMap { it.blocks.asSequence() }.firstOrNull { it.id == pinned }
          val visibleIds =
            pinnedBlock?.noteIds ?: rows
              .getOrNull(
                scroll.firstVisibleItemIndex,
              )?.noteIds
              .orEmpty()
              .filter { byKind[byId[it]?.kind]?.tapOnly != true }
          val panel = visibleIds.mapNotNull { byId[it] }.filter { visible(it) }
          if (panel.isNotEmpty()) {
            renderNotes(panel)
            if (pinnedBlock != null) TextButton({ pinned = null }) { Text(t("marginNotes.dismiss", "Hide notes")) }
          }
        }
      }
    }
  }
}
