package dev.molecule
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive

data class NotificationItem(
  val id: String,
  val title: ContentSlot,
  val body: ContentSlot? = null,
  val timestamp: ContentSlot? = null,
  val leading: ContentSlot? = null,
  val read: Boolean = false,
  val onClick: (() -> Unit)? = null,
)

@Composable
fun MoleculeNotificationCenter(
  items: List<NotificationItem>,
  onMarkAllRead: (() -> Unit)? = null,
  onViewAll: (() -> Unit)? = null,
  emptyState: ContentSlot? = null,
  title: ContentSlot? = null,
  lastError: Throwable? = null,
  onRetry: (() -> Unit)? = null,
) {
  val colors = MaterialTheme.colorScheme
  val gap = LocalTokens.current.gap
  val unread = t("notifications.unread", "Unread")
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Column(Modifier.weight(1f)) {
        title?.invoke() ?: Text(t("notifications.title", "Notifications"), style = MaterialTheme.typography.titleLarge)
      }
      if (items.isNotEmpty() && onMarkAllRead != null)TextButton(onMarkAllRead) { Text(t("notifications.markAllRead", "Mark all as read")) }
    }
    if (lastError != null) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Text(t("notifications.loadError", "Could not load notifications."), Modifier.weight(1f), color = colors.error)
        TextButton(onClick = { onRetry?.invoke() }, enabled = onRetry != null) { Text(t("notifications.retry", "Retry")) }
      }
    }
    if (items.isEmpty())emptyState?.invoke() ?: Text(t("notifications.empty", "No notifications"))
    items.forEach { item ->
      key(item.id) {
        val action = item.onClick?.let { Modifier.clickable(role = Role.Button, onClick = it) } ?: Modifier
        Surface(
          modifier =
            Modifier.fillMaxWidth().then(action).semantics {
              if (!item.read) stateDescription = unread
            },
          color = if (item.read)colors.surface else colors.primaryContainer,
        ) {
          Row(Modifier.padding(gap), horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
            item.leading?.invoke()
            Column(Modifier.weight(1f)) {
              item.title()
              item.body?.invoke()
            }
            item.timestamp?.invoke()
            MoleculeNotificationDot(!item.read, Tone.Primary)
          }
        }
      }
    }
    if (items.isNotEmpty() && onViewAll != null)TextButton(onViewAll) { Text(t("notifications.viewAll", "View all")) }
  }
}

enum class LogSeverity(
  val tone: Tone,
) {
  Trace(Tone.Neutral),
  Debug(Tone.Info),
  Info(Tone.Success),
  Warn(Tone.Warning),
  Error(Tone.Error),
  Fatal(Tone.Error),
}

data class LogRow(
  val id: String,
  val timestamp: String,
  val level: LogSeverity,
  val message: String,
  val service: String? = null,
  val traceId: String? = null,
  val data: JsonElement? = null,
)

private val logJson = Json { prettyPrint = true }

private fun logDetails(data: JsonElement): String {
  if (data is JsonPrimitive && data.isString)return redactLogText(data.content)
  return logJson.encodeToString(JsonElement.serializer(), redactLogData(data))
}

@Composable
fun MoleculeLogViewer(
  entries: List<LogRow>,
  emptyState: ContentSlot? = null,
  onToggle: ((String, Boolean) -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  var expanded by remember { mutableStateOf(emptySet<String>()) }
  val open = t("logViewer.expanded", "Expanded")
  val closed = t("logViewer.collapsed", "Collapsed")
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    if (entries.isEmpty())emptyState?.invoke()
    entries.forEach { entry ->
      key(entry.id) {
        val visible = entry.id in expanded
        Row(
          Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button) {
              expanded = if (visible)expanded - entry.id else expanded + entry.id
              onToggle?.invoke(entry.id, !visible)
            }.semantics { stateDescription = if (visible)open else closed }
            .padding(gap),
          horizontalArrangement = Arrangement.spacedBy(gap),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text(entry.timestamp, style = MaterialTheme.typography.labelSmall)
          MoleculeStatusBadge(entry.level.name.uppercase(), entry.level.tone)
          Column(Modifier.weight(1f)) {
            entry.service?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
            Text(redactLogText(entry.message))
          }
          Text(if (visible)"−" else "+")
        }
        if (visible) {
          SelectionContainer {
            Column {
              entry.traceId?.let { Text(t("logViewer.trace", "Trace {{id}}", mapOf("id" to it))) }
              entry.data?.let { Text(remember(it) { logDetails(it) }, style = MaterialTheme.typography.bodySmall) }
            }
          }
        }
      }
    }
  }
}
