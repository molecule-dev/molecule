package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics

@Composable
fun MoleculeInboxRow(
  sender: AvatarPerson,
  subject: String,
  preview: ContentSlot? = null,
  timestamp: ContentSlot? = null,
  unread: Boolean = false,
  starred: Boolean = false,
  hasAttachment: Boolean = false,
  labels: ContentSlot? = null,
  selection: ContentSlot? = null,
  onOpen: (() -> Unit)? = null,
  onToggleStar: ((Boolean) -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  val open = if (onOpen == null)Modifier else Modifier.clickable(role = Role.Button, onClick = onOpen)
  Row(
    Modifier.fillMaxWidth().padding(gap),
    horizontalArrangement = Arrangement.spacedBy(gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    selection?.invoke()
    Row(Modifier.weight(1f).then(open), horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
      PersonAvatar(sender, AvatarSize.Medium)
      Column(Modifier.weight(1f)) {
        Text(sender.name, style = MaterialTheme.typography.labelLarge)
        Text(subject, style = if (unread)MaterialTheme.typography.titleMedium else MaterialTheme.typography.bodyMedium)
        preview?.invoke()
      }
      Column(horizontalAlignment = Alignment.End) {
        timestamp?.invoke()
        if (hasAttachment) Text(t("inboxRow.hasAttachment", "Has attachment"), style = MaterialTheme.typography.labelSmall)
        if (unread) {
          val desc = t("inboxRow.unread", "Unread")
          MoleculeNotificationDot(modifier = Modifier.semantics { contentDescription = desc })
        }
      }
    }
    labels?.invoke()
    if (onToggleStar != null) {
      val label = if (starred)t("inboxRow.unstar", "Unstar") else t("inboxRow.star", "Star")
      IconToggleButton(starred, onToggleStar, Modifier.semantics { contentDescription = label }) {
        Text(
          if (starred)"★" else "☆",
          color = if (starred)LocalTokens.current.color(Tone.Warning.key) else MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
    }
  }
}

@Composable
fun MoleculeMessagePreview(
  name: String,
  preview: String,
  timestamp: String,
  unread: Int = 0,
  presence: Presence? = null,
  active: Boolean = false,
  channelIcon: ContentSlot? = null,
  initials: String? = null,
  unreadLabel: String? = null,
  onOpen: (() -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  val scheme = MaterialTheme.colorScheme
  val open = if (onOpen == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onOpen)
  Surface(
    modifier =
      Modifier.fillMaxWidth().then(open).semantics {
        selected = active
      },
    color = if (active)scheme.secondaryContainer else scheme.surface,
  ) {
    Row(Modifier.padding(gap), horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
      MoleculeAvatarWithPresence(presence) {
        PersonAvatar(AvatarPerson(name, image = initials?.let { value -> { Text(value) } }), AvatarSize.Medium)
      }
      Column(Modifier.weight(1f)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap)) {
          Text(
            name,
            Modifier.weight(1f),
            style =
              if (unread >
                0
              ) {
                MaterialTheme.typography.titleMedium
              } else {
                MaterialTheme.typography.bodyMedium
              },
          )
          Text(timestamp, style = MaterialTheme.typography.labelSmall)
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap)) {
          channelIcon?.invoke()
          Text(preview, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
          if (unread > 0) {
            val label = unreadLabel ?: t("messagePreview.unread", "{{count}} unread", mapOf("count" to unread.toString()))
            MoleculeNotificationBadge(unread, max = Int.MAX_VALUE, modifier = Modifier.semantics { contentDescription = label })
          }
        }
      }
    }
  }
}
