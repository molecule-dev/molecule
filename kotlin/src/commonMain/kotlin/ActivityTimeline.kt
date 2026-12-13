package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.LayoutDirection

data class TimelineEventData(
  val id: String,
  val kind: String,
  val title: ContentSlot,
  val description: ContentSlot? = null,
  val occurredAt: String? = null,
  val meta: ContentSlot? = null,
  val href: String? = null,
  val footer: ContentSlot? = null,
)

data class TimelineTone(
  val symbol: String = "event",
  val foreground: Tone = Tone.Primary,
  val icon: ContentSlot? = null,
)

@Composable
fun MoleculeActivityTimelineDot(tone: TimelineTone) {
  Surface(
    shape = CircleShape,
    color = MaterialTheme.colorScheme.surfaceVariant,
    contentColor = LocalTokens.current.color(tone.foreground.key),
  ) {
    Box(Modifier.size(LocalTokens.current.control), contentAlignment = Alignment.Center) {
      if (tone.icon != null) {
        tone.icon.invoke()
      } else {
        val symbols by produceState<GlyphSet?>(null) { value = SymbolFace.Material.load() }
        symbols?.let { MoleculeGlyph(it, tone.symbol) }
      }
    }
  }
}

@Composable
fun MoleculeActivityTimelineRow(
  event: TimelineEventData,
  tone: TimelineTone = TimelineTone(),
  wrapper: (@Composable (ContentSlot) -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  val inner: ContentSlot = {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
      MoleculeActivityTimelineDot(tone)
      Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
          Box(Modifier.weight(1f).semantics { heading() }) { event.title() }
          event.meta?.invoke()
        }
        event.description?.invoke()
        event.footer?.invoke()
      }
    }
  }
  if (wrapper != null)wrapper(inner) else inner()
}

@Composable
fun MoleculeActivityTimeline(
  events: List<TimelineEventData>,
  toneByKind: Map<String, TimelineTone> = emptyMap(),
  defaultTone: TimelineTone = TimelineTone(),
  rowWrapper: (@Composable (TimelineEventData, ContentSlot) -> Unit)? = null,
  header: ContentSlot? = null,
  footer: ContentSlot? = null,
) {
  val tokens = LocalTokens.current
  val rail = MaterialTheme.colorScheme.outlineVariant
  Card {
    Column(Modifier.padding(tokens.gap), verticalArrangement = Arrangement.spacedBy(tokens.gap)) {
      header?.invoke()
      Column(
        verticalArrangement = Arrangement.spacedBy(tokens.gap),
        modifier =
          Modifier.drawBehind {
            val radius = tokens.control.toPx() / 2
            val x = if (layoutDirection == LayoutDirection.Ltr)radius else size.width - radius
            if (events.size > 1)drawLine(rail, Offset(x, radius), Offset(x, size.height - radius), tokens.gap.toPx() / 8)
          },
      ) {
        events.forEach { event ->
          key(event.id) {
            val tone = toneByKind[event.kind] ?: defaultTone
            if (rowWrapper ==
              null
            ) {
              MoleculeActivityTimelineRow(event, tone)
            } else {
              MoleculeActivityTimelineRow(event, tone) { content -> rowWrapper(event, content) }
            }
          }
        }
      }
      footer?.invoke()
    }
  }
}
