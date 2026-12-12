package dev.molecule
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

data class AvatarPerson(
  val name: String,
  val alt: String = name,
  val image: ContentSlot? = null,
)

enum class AvatarSize { ExtraSmall, Small, Medium, Large }

@Composable
internal fun PersonAvatar(
  person: AvatarPerson,
  size: AvatarSize,
) {
  val tokens = LocalTokens.current
  val diameter =
    when (size) {
      AvatarSize.ExtraSmall -> tokens.gap * 1.5f
      AvatarSize.Small -> tokens.gap * 2
      AvatarSize.Medium -> tokens.control
      AvatarSize.Large ->
        tokens.control *
          1.5f
    }
  val palette = MaterialTheme.colorScheme
  Box(
    Modifier
      .size(
        diameter,
      ).clip(CircleShape)
      .background(palette.primaryContainer)
      .border(tokens.gap / 8, palette.surface, CircleShape)
      .clearAndSetSemantics {
        contentDescription =
          person.alt
      },
    contentAlignment = Alignment.Center,
  ) {
    val initials =
      person.name
        .trim()
        .split(Regex("\\s+"))
        .take(2)
        .joinToString("") { it.take(1) }
        .uppercase()
    person.image?.invoke() ?: Text(initials, style = MaterialTheme.typography.labelSmall, color = palette.onPrimaryContainer)
  }
}

@Composable
fun MoleculeAvatarStack(
  people: List<AvatarPerson>,
  max: Int = 4,
  size: AvatarSize = AvatarSize.Small,
) {
  val visible = people.take(max.coerceAtLeast(0))
  val remaining = people.size - visible.size
  Row(horizontalArrangement = Arrangement.spacedBy(-LocalTokens.current.gap / 2)) {
    visible.forEach { PersonAvatar(it, size) }
    if (remaining > 0) {
      val label = t("avatarStack.more", "+{{count}} more", mapOf("count" to remaining.toString()))
      PersonAvatar(
        AvatarPerson("", label) {
          Text(
            t("avatarStack.overflowPrefix", "+") + remaining,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onPrimaryContainer,
          )
        },
        size,
      )
    }
  }
}

@Composable
fun MoleculeUserChip(
  person: AvatarPerson,
  size: AvatarSize = AvatarSize.Small,
  onOpen: (() -> Unit)? = null,
  subtitle: ContentSlot? = null,
  trailing: ContentSlot? = null,
) {
  Row(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap), verticalAlignment = Alignment.CenterVertically) {
    PersonAvatar(person, size)
    Column {
      Text(
        person.name,
        modifier = if (onOpen == null)Modifier else Modifier.clickable(onClick = onOpen),
        style = MaterialTheme.typography.titleSmall,
      )
      subtitle?.invoke()
    }
    trailing?.invoke()
  }
}

data class EmojiReaction(
  val emoji: String,
  val count: Int,
  val mine: Boolean = false,
)

@Composable
fun MoleculeEmojiReactions(
  reactions: List<EmojiReaction>,
  onToggle: ((String) -> Unit)? = null,
  quickPicks: List<String> = listOf("👍", "❤️", "🎉", "😄", "😢", "🙏"),
  onAdd: ((String) -> Unit)? = null,
  tooltip: (@Composable (EmojiReaction) -> Unit)? = null,
) {
  var expanded by remember { mutableStateOf(false) }
  var tip by remember { mutableStateOf<String?>(null) }
  Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    for (reaction in reactions) {
      val count = t("reactions.count", "{{count}} reactions", mapOf("count" to reaction.count.toString()))
      Box {
        FilterChip(
          reaction.mine,
          {
            onToggle?.invoke(reaction.emoji)
            if (tooltip != null)tip = reaction.emoji
          },
          { Text("${reaction.emoji} ${reaction.count}") },
          modifier = Modifier.semantics { contentDescription = "${reaction.emoji} $count" },
          enabled =
            onToggle != null || tooltip != null,
        )
        if (tooltip != null)DropdownMenu(tip == reaction.emoji, { tip = null }) { tooltip(reaction) }
      }
    }
    if (onAdd != null) {
      val label = t("reactions.add", "Add reaction")
      Box {
        TextButton({ expanded = true }, modifier = Modifier.semantics { contentDescription = label }) { Text("+") }
        DropdownMenu(expanded, { expanded = false }) {
          quickPicks.forEach { emoji ->
            DropdownMenuItem(text = { Text(emoji) }, onClick = {
              expanded = false
              onAdd(emoji)
            })
          }
        }
      }
    }
  }
}
