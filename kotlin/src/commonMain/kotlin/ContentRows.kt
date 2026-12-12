package dev.molecule
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics

typealias ContentSlot = @Composable () -> Unit

@Composable
private fun ContentRow(
  title: String?,
  leading: ContentSlot?,
  actions: ContentSlot?,
  onClick: (() -> Unit)?,
  color: Color = MaterialTheme.colorScheme.surface,
  body: ContentSlot,
) {
  val gap = LocalTokens.current.gap
  val press = if (onClick == null)Modifier else Modifier.clickable(onClick = onClick)
  Row(
    Modifier.fillMaxWidth().background(color, MaterialTheme.shapes.medium).padding(gap),
    horizontalArrangement = Arrangement.spacedBy(gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    leading?.invoke()
    Column(Modifier.weight(1f).then(press), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      title?.let { Text(it, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium) }
      body()
    }
    actions?.invoke()
  }
}

@Composable
private fun FactLine(vararg fields: String?) {
  FlowRow(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    for (field in fields.filterNotNull())Text(field, style = MaterialTheme.typography.bodySmall)
  }
}

@Composable
fun MoleculeJobListingRow(
  title: String,
  company: String? = null,
  location: String? = null,
  type: String? = null,
  salary: String? = null,
  postedAt: String? = null,
  leading: ContentSlot? = null,
  actions: ContentSlot? = null,
  tags: ContentSlot? = null,
  onClick: (() -> Unit)? = null,
) {
  ContentRow(title, leading, actions, onClick) {
    FactLine(company, location, type)
    FactLine(salary, postedAt)
    tags?.invoke()
  }
}

@Composable
fun MoleculeNoteCard(
  body: String,
  title: String? = null,
  color: Color = MaterialTheme.colorScheme.surfaceContainer,
  pinned: Boolean = false,
  modifiedAt: String? = null,
  actions: ContentSlot? = null,
  onClick: (() -> Unit)? = null,
) {
  ContentRow(title, null, actions, onClick, color) {
    if (pinned)Text(t("noteCard.aria.pinned", "Pinned"), style = MaterialTheme.typography.labelSmall)
    Text(body)
    FactLine(modifiedAt)
  }
}

@Composable
fun MoleculeMedicationRow(
  name: String,
  dosage: String? = null,
  form: String? = null,
  color: Color = MaterialTheme.colorScheme.primary,
  instructions: String? = null,
  prescriber: String? = null,
  supplyDays: Int? = null,
  refills: Int? = null,
  actions: ContentSlot? = null,
) {
  ContentRow(name, { Box(Modifier.size(LocalTokens.current.gap).background(color, CircleShape)) }, actions, null) {
    FactLine(dosage, form)
    instructions?.let { Text(it) }
    prescriber?.let { Text(t("medication.prescribedBy", "Prescribed by") + " " + it) }
    FactLine(
      supplyDays?.let { t("medication.supplyDays", "{{days}} day supply", mapOf("days" to it.toString())) },
      refills?.let { t("medication.refills", "{{refills}} refills", mapOf("refills" to it.toString())) },
    )
  }
}

@Composable
fun MoleculeForumThreadRow(
  title: String,
  excerpt: String? = null,
  voteScore: Int? = null,
  replyCount: Int? = null,
  viewCount: Int? = null,
  pinned: Boolean = false,
  locked: Boolean = false,
  author: String? = null,
  createdAt: String? = null,
  tags: ContentSlot? = null,
  voteControls: ContentSlot? = null,
  onClick: (() -> Unit)? = null,
) {
  ContentRow(title, voteControls, null, onClick) {
    FactLine(
      if (pinned)t("forumThreadRow.aria.pinned", "Pinned")else null,
      if (locked)t("forumThreadRow.aria.locked", "Locked")else null,
      author,
      createdAt,
    )
    excerpt?.let { Text(it) }
    tags?.invoke()
    FactLine(
      voteScore?.takeIf { voteControls == null }?.let { it.toString() + " " + t("forumThreadRow.label.votes", "votes") },
      replyCount?.let { t("forumThreadRow.label.replies", "{{count}} replies", mapOf("count" to it.toString())) },
      viewCount?.let { t("forumThreadRow.label.views", "{{count}} views", mapOf("count" to it.toString())) },
    )
  }
}
