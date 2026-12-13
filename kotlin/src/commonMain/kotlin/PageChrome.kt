package dev.molecule
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight

data class NavGroup(
  val id: String,
  val items: List<NavItem>,
  val heading: String? = null,
)

data class FooterLink(
  val label: String,
  val to: String? = null,
)

@Composable
fun MoleculeTopNav(
  items: List<NavItem>,
  activeId: String?,
  onSelect: (NavItem) -> Unit,
  logo: ContentSlot? = null,
  right: ContentSlot? = null,
) {
  Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
    logo?.invoke()
    Column(Modifier.weight(1f)) {
      NavigationLinks(items, { it.id == activeId }, t("navChrome.aria.main", "Main"), false, onSelect)
    }
    right?.invoke()
  }
}

@Composable
fun MoleculeBottomNav(
  items: List<NavItem>,
  activeId: String?,
  onSelect: (NavItem) -> Unit,
) {
  NavigationLinks(items, { it.id == activeId }, t("navChrome.aria.bottom", "Bottom"), false, onSelect)
}

@Composable
fun MoleculeSideNav(
  items: List<NavItem>,
  activeId: String?,
  onSelect: (NavItem) -> Unit,
  groups: List<NavGroup> = emptyList(),
  header: ContentSlot? = null,
  footer: ContentSlot? = null,
) {
  val label = t("navChrome.aria.sidebar", "Sidebar")
  Column(Modifier.semantics { contentDescription = label }, verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    header?.invoke()
    for (group in groups.ifEmpty { listOf(NavGroup("default", items)) }) {
      group.heading?.let { Text(it, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium) }
      NavigationLinks(group.items, { it.id == activeId }, group.heading ?: label, true, onSelect)
    }
    footer?.invoke()
  }
}

@Composable
fun MoleculeShellFooter(
  links: List<FooterLink>,
  onNavigate: (String) -> Unit,
  logo: ContentSlot? = null,
  copyright: ContentSlot? = null,
  right: ContentSlot? = null,
) {
  val label = t("navChrome.aria.footer", "Footer")
  Row(
    Modifier
      .semantics {
        contentDescription = label
      }.horizontalScroll(
        rememberScrollState(),
      ),
    horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    logo?.invoke()
    copyright?.invoke()
    links.forEach { item ->
      if (item.to != null) TextButton({ onNavigate(item.to) }) { Text(item.label) } else Text(item.label)
    }
    right?.invoke()
  }
}

@Composable
fun MoleculePageHeader(
  title: String,
  subtitle: String? = null,
  icon: ContentSlot? = null,
  breadcrumbs: ContentSlot? = null,
  actions: ContentSlot? = null,
  meta: ContentSlot? = null,
  emphasize: Boolean = false,
) {
  val gap = LocalTokens.current.gap
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    breadcrumbs?.invoke()
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
      icon?.invoke()
      Column(Modifier.weight(1f)) {
        val titleStyle = MaterialTheme.typography.headlineSmall
        Text(
          title,
          Modifier.semantics { heading() },
          style = if (emphasize) titleStyle.copy(fontWeight = FontWeight.ExtraBold) else titleStyle,
        )
        subtitle?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
      }
      actions?.invoke()
    }
    meta?.invoke()
  }
}

@Composable
fun MoleculeHeroSection(
  title: String,
  eyebrow: String? = null,
  description: String? = null,
  primaryAction: ContentSlot? = null,
  secondaryAction: ContentSlot? = null,
  media: ContentSlot? = null,
  centered: Boolean = false,
) {
  val tokens = LocalTokens.current
  val copy: ContentSlot = {
    Column(
      verticalArrangement = Arrangement.spacedBy(tokens.gap),
      horizontalAlignment = if (centered) Alignment.CenterHorizontally else Alignment.Start,
    ) {
      eyebrow?.let { Text(it, style = MaterialTheme.typography.labelLarge) }
      Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineLarge)
      description?.let { Text(it, style = MaterialTheme.typography.bodyLarge) }
      Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(tokens.gap)) {
        primaryAction?.invoke()
        secondaryAction?.invoke()
      }
    }
  }
  BoxWithConstraints(Modifier.fillMaxWidth()) {
    if (media != null && !centered && maxWidth >= tokens.width * 2) {
      Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(tokens.gap),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Column(Modifier.weight(1f)) { copy() }
        Column(Modifier.weight(1f)) { media() }
      }
    } else {
      Column(
        Modifier.fillMaxWidth(),
        horizontalAlignment = if (centered) Alignment.CenterHorizontally else Alignment.Start,
        verticalArrangement = Arrangement.spacedBy(tokens.gap),
      ) {
        copy()
        media?.invoke()
      }
    }
  }
}
