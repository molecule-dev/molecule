package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.Key as ComposeKey

data class MessageAttachment(
  val id: String,
  val name: String,
  val size: String? = null,
  val icon: ContentSlot? = null,
  val action: ContentSlot? = null,
)

data class MessageReaction(
  val emoji: String,
  val count: Int,
  val reactedByMe: Boolean = false,
)

data class ChatMessage(
  val id: String,
  val authorId: String,
  val author: AvatarPerson,
  val body: ContentSlot,
  val timestamp: ContentSlot,
  val attachments: ContentSlot? = null,
  val reactions: ContentSlot? = null,
  val thread: ContentSlot? = null,
)

@Composable
fun MoleculeMessageAttachments(attachments: List<MessageAttachment>) {
  Column {
    attachments.forEach { item ->
      key(item.id) {
        Row(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2), verticalAlignment = Alignment.CenterVertically) {
          item.icon?.invoke()
          Text(item.name, Modifier.weight(1f))
          item.size?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
          item.action?.invoke()
        }
      }
    }
  }
}

@Composable
fun MoleculeMessageReactions(
  reactions: List<MessageReaction>,
  onToggle: ((String) -> Unit)? = null,
  onAdd: (() -> Unit)? = null,
) {
  FlowRow(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    for (reaction in reactions) {
      FilterChip(reaction.reactedByMe, {
        onToggle?.invoke(reaction.emoji)
      }, enabled = onToggle != null, label = { Text(reaction.emoji + " " + reaction.count) })
    }
    if (onAdd != null) TextButton(onAdd) { Text(t("reaction.add", "Add reaction")) }
  }
}

@Composable
fun MoleculeThreadIndicator(
  replyCount: Int,
  lastReplyAt: ContentSlot? = null,
  onOpen: (() -> Unit)? = null,
) {
  val label = t("thread.replies", if (replyCount == 1) "{{count}} reply" else "{{count}} replies", mapOf("count" to replyCount.toString()))
  TextButton({ onOpen?.invoke() }, enabled = onOpen != null) {
    Text(label)
    if (lastReplyAt != null) {
      Text(" · ")
      lastReplyAt()
    }
  }
}

@Composable
fun MoleculeMessageBubble(
  message: ChatMessage,
  isSelf: Boolean = false,
  showMeta: Boolean = true,
) {
  val gap = LocalTokens.current.gap
  Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
    if (!isSelf) PersonAvatar(message.author, AvatarSize.Small)
    Column(Modifier.weight(1f), horizontalAlignment = if (isSelf) Alignment.End else Alignment.Start) {
      if (showMeta) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
          Text(message.author.name, style = MaterialTheme.typography.labelLarge)
          message.timestamp()
        }
      }
      Surface(
        color = if (isSelf) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant,
        shape = MaterialTheme.shapes.medium,
      ) {
        Column(Modifier.padding(gap / 2)) { message.body() }
      }
      message.attachments?.invoke()
      message.reactions?.invoke()
      message.thread?.invoke()
    }
    if (isSelf) PersonAvatar(message.author, AvatarSize.Small)
  }
}

@Composable
fun MoleculeMessageList(
  messages: List<ChatMessage>,
  selfAuthorId: String? = null,
  separator: (@Composable (ChatMessage, Int) -> Unit)? = null,
  emptyState: ContentSlot? = null,
) {
  if (messages.isEmpty()) {
    emptyState?.invoke()
    return
  }
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    messages.forEachIndexed { index, message ->
      key(message.id) {
        separator?.invoke(message, index)
        MoleculeMessageBubble(message, message.authorId == selfAuthorId)
      }
    }
  }
}

@Composable
fun MoleculeMessageComposer(
  onSubmit: (String) -> Unit,
  placeholder: String? = null,
  submitOnEnter: Boolean = true,
  leading: ContentSlot? = null,
  trailing: ContentSlot? = null,
  disabled: Boolean = false,
) {
  var value by remember { mutableStateOf("") }

  fun send() {
    val text = value.trim()
    if (disabled || text.isEmpty()) return
    onSubmit(text)
    value = ""
  }
  Row(
    Modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    leading?.invoke()
    OutlinedTextField(
      value,
      { value = it },
      Modifier.weight(1f).onPreviewKeyEvent {
        if (!disabled && submitOnEnter && it.key == ComposeKey.Enter && it.type == KeyEventType.KeyDown &&
          (it.isCtrlPressed || it.isMetaPressed)
        ) {
          send()
          true
        } else {
          false
        }
      },
      enabled = !disabled,
      label = { Text(placeholder ?: t("composer.placeholder", "Write a message…")) },
    )
    trailing?.invoke()
    Button({ send() }, enabled = !disabled && value.isNotBlank()) { Text(t("composer.send", "Send")) }
  }
}
