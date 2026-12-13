package dev.molecule
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

enum class ContactLayout { Card, Row, Compact }

data class ContactFields(
  val person: AvatarPerson,
  val email: String? = null,
  val phone: String? = null,
  val role: ContentSlot? = null,
  val address: ContentSlot? = null,
  val company: ContentSlot? = null,
)

private fun Modifier.activate(onClick: (() -> Unit)?) = if (onClick == null)this else clickable(role = Role.Button, onClick = onClick)

@Composable
fun MoleculeContactDisplay(
  contact: ContactFields,
  layout: ContactLayout = ContactLayout.Card,
  actions: ContentSlot? = null,
  onClick: (() -> Unit)? = null,
  open: (String) -> Unit,
) {
  val gap = LocalTokens.current.gap
  val compact = layout == ContactLayout.Compact
  val picture: ContentSlot = { PersonAvatar(contact.person, if (compact)AvatarSize.Small else AvatarSize.Medium) }
  val details: ContentSlot = {
    Column {
      Text(contact.person.name, style = if (compact)MaterialTheme.typography.titleSmall else MaterialTheme.typography.titleMedium)
      contact.role?.invoke()
      contact.company?.invoke()
      if (!compact) {
        contact.email?.takeIf { it.isNotBlank() }?.let { email -> TextButton({ open("mailto:$email") }) { Text(email) } }
        contact.phone?.takeIf { it.isNotBlank() }?.let { phone -> TextButton({ open("tel:$phone") }) { Text(phone) } }
        contact.address?.invoke()
      }
    }
  }
  if (layout == ContactLayout.Card) {
    Card(Modifier.fillMaxWidth().activate(onClick)) {
      Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap)) {
        picture()
        details()
        actions?.invoke()
      }
    }
  } else {
    Row(
      Modifier.fillMaxWidth().activate(onClick).padding(gap),
      horizontalArrangement = Arrangement.spacedBy(if (compact)gap / 2 else gap),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      picture()
      Column(Modifier.weight(1f)) { details() }
      actions?.invoke()
    }
  }
}

enum class AuthorSocial(
  val label: String,
) {
  Twitter("Twitter"),
  GitHub("GitHub"),
  LinkedIn("LinkedIn"),
  Mastodon("Mastodon"),
  Website("Website"),
}

fun AuthorSocial.resolve(value: String): String {
  val trimmed = value.trim()
  if (trimmed.startsWith("http://", true) || trimmed.startsWith("https://", true))return trimmed
  val handle = trimmed.removePrefix("@")
  return when (this) {
    AuthorSocial.Website -> "https://" + trimmed.trimStart('/')
    AuthorSocial.Twitter -> "https://twitter.com/$handle"
    AuthorSocial.GitHub -> "https://github.com/$handle"
    AuthorSocial.LinkedIn -> "https://www.linkedin.com/in/$handle"
    AuthorSocial.Mastodon -> {
      val parts = handle.split('@')
      if (parts.size == 2)"https://${parts[1]}/@${parts[0]}" else "https://mastodon.social/@$handle"
    }
  }
}

data class AuthorBio(
  val id: String,
  val person: AvatarPerson,
  val bio: String? = null,
  val href: String? = null,
  val socials: Map<AuthorSocial, String> = emptyMap(),
)

@Composable
fun MoleculeAuthorBioCard(
  author: AuthorBio,
  compact: Boolean = true,
  following: Boolean = false,
  onFollow: ((Boolean) -> Unit)? = null,
  open: (String) -> Unit,
) {
  val gap = LocalTokens.current.gap
  val name = author.person.name
  val follow: ContentSlot = {
    if (onFollow !=
      null
    ) {
      FilterChip(following, {
        onFollow(!following)
      }, { Text(if (following)t("authorBioCard.following", "Following") else t("authorBioCard.follow", "Follow")) })
    }
  }
  Card {
    Row(Modifier.fillMaxWidth().padding(gap), horizontalArrangement = Arrangement.spacedBy(gap)) {
      PersonAvatar(author.person, if (compact)AvatarSize.Medium else AvatarSize.Large)
      Column(Modifier.weight(1f)) {
        Text(name, Modifier.activate(author.href?.let { target -> { open(target) } }), style = MaterialTheme.typography.titleMedium)
        author.bio?.let { Text(it) }
        FlowRow {
          for ((key, value) in author.socials) {
            if (value.isBlank())continue
            val path = "authorBioCard.social." + key.name.lowercase()
            val fallback = if (key == AuthorSocial.Website)"{{name}}'s website" else "{{name}} on ${key.label}"
            val description = t(path, fallback, mapOf("name" to name))
            TextButton(
              { open(key.resolve(value)) },
              Modifier.semantics { contentDescription = description },
            ) { Text(t("$path.label", key.label)) }
          }
          if (!compact)follow()
        }
      }
      if (compact)follow()
    }
  }
}

@Composable
fun <T> MoleculeRelatedItemsCard(
  title: String,
  items: List<T>,
  icon: ContentSlot? = null,
  onItemClick: ((T, Int) -> Unit)? = null,
  emptyState: ContentSlot? = null,
  viewAll: (() -> Unit)? = null,
  headerActions: ContentSlot? = null,
  renderItem: @Composable (T, Int) -> Unit,
) {
  val gap = LocalTokens.current.gap
  Card {
    Column(Modifier.fillMaxWidth().padding(gap), verticalArrangement = Arrangement.spacedBy(gap)) {
      Row(horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
        icon?.invoke()
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
        headerActions?.invoke()
        if (viewAll != null)TextButton(viewAll) { Text(t("relatedItemsCard.viewAll", "View all")) }
      }
      if (items.isEmpty())emptyState?.invoke()
      items.forEachIndexed { index, item ->
        Column(Modifier.fillMaxWidth().activate(onItemClick?.let { callback -> { callback(item, index) } })) {
          renderItem(item, index)
        }
      }
    }
  }
}

@Composable
fun MoleculeVendorCard(
  vendor: AvatarPerson,
  description: ContentSlot? = null,
  rating: Double? = null,
  reviewCount: Int? = null,
  memberSince: ContentSlot? = null,
  badges: ContentSlot? = null,
  actions: ContentSlot? = null,
  onClick: (() -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap
  Card(Modifier.fillMaxWidth().activate(onClick)) {
    Row(Modifier.padding(gap), horizontalArrangement = Arrangement.spacedBy(gap)) {
      PersonAvatar(vendor, AvatarSize.Large)
      Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        Text(vendor.name, style = MaterialTheme.typography.titleMedium)
        description?.invoke()
        FlowRow(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
          if (rating != null && rating.isFinite()) {
            val tenth = kotlin.math.floor(rating.coerceIn(0.0, 5.0) * 10 + 0.5).toInt()
            val score = "${tenth / 10}.${tenth % 10}"
            val label = t("vendorCard.rating", "Rated {{score}} out of 5", mapOf("score" to score))
            Text("★ $score", Modifier.semantics { contentDescription = label })
            if (reviewCount != null)Text("($reviewCount)")
          }
          memberSince?.invoke()
        }
        badges?.invoke()
      }
      actions?.invoke()
    }
  }
}

enum class IntegrationStatus(
  val tone: Tone,
  val label: String,
) {
  Connected(Tone.Success, "Connected"),
  Disconnected(Tone.Neutral, "Not connected"),
  Pending(Tone.Warning, "Connecting…"),
  Error(Tone.Error, "Error"),
}

data class IntegrationAction(
  val label: String,
  val loading: Boolean = false,
  val disabled: Boolean = false,
  val invoke: () -> Unit,
)

@Composable
fun MoleculeIntegrationCard(
  title: String,
  icon: ContentSlot? = null,
  description: ContentSlot? = null,
  status: IntegrationStatus = IntegrationStatus.Disconnected,
  action: IntegrationAction? = null,
  highlighted: Boolean = false,
) {
  val gap = LocalTokens.current.gap
  val background = if (highlighted)MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant
  Card(
    Modifier.fillMaxWidth(),
    colors =
      androidx.compose.material3.CardDefaults
        .cardColors(containerColor = background),
  ) {
    Row(Modifier.padding(gap), horizontalArrangement = Arrangement.spacedBy(gap)) {
      icon?.invoke()
      Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        Text(title, style = MaterialTheme.typography.titleMedium)
        description?.invoke()
        FlowRow(horizontalArrangement = Arrangement.spacedBy(gap)) {
          MoleculeStatusBadge(t("integrationCard.status." + status.name.lowercase(), status.label), status.tone)
          if (action != null) {
            val label = if (action.loading) Modifier.semantics { contentDescription = action.label } else Modifier
            TextButton(action.invoke, modifier = label, enabled = !action.disabled && !action.loading) {
              if (action.loading) {
                androidx.compose.material3.CircularProgressIndicator()
              } else {
                Text(action.label)
              }
            }
          }
        }
      }
    }
  }
}
