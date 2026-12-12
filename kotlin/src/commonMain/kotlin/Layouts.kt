package dev.molecule
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp

@Composable
fun MoleculeShellLayout(
  header: ContentSlot? = null,
  footer: ContentSlot? = null,
  maxWidth: Dp = Dp.Infinity,
  content: ContentSlot,
) {
  Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
    header?.invoke()
    Box(Modifier.widthIn(max = maxWidth).fillMaxWidth().padding(LocalTokens.current.gap)) { content() }
    footer?.invoke()
  }
}

@Composable
private fun AdaptiveColumns(
  width: Dp,
  left: Boolean,
  side: ContentSlot?,
  main: ContentSlot,
) {
  val gap = LocalTokens.current.gap
  BoxWithConstraints(Modifier.fillMaxWidth()) {
    if (side == null) {
      main()
    } else if (maxWidth < width * 3) {
      Column(verticalArrangement = Arrangement.spacedBy(gap)) {
        if (left)side()
        main()
        if (!left)side()
      }
    } else {
      Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
        if (left)Box(Modifier.width(width)) { side() }
        Box(Modifier.weight(1f)) { main() }
        if (!left)Box(Modifier.width(width)) { side() }
      }
    }
  }
}

@Composable
fun MoleculeDetailPageLayout(
  breadcrumb: ContentSlot? = null,
  topBar: ContentSlot? = null,
  sidebar: ContentSlot? = null,
  sidebarOnLeft: Boolean = false,
  sidebarWidth: Dp = LocalTokens.current.control * 6,
  main: ContentSlot,
) {
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    breadcrumb?.invoke()
    topBar?.invoke()
    AdaptiveColumns(sidebarWidth, sidebarOnLeft, sidebar, main)
  }
}

data class NavItem(
  val id: String,
  val label: String,
  val to: String = id,
  val icon: ContentSlot? = null,
  val badge: ContentSlot? = null,
  val disabled: Boolean = false,
)

@Composable
internal fun NavigationLinks(
  items: List<NavItem>,
  active: (NavItem) -> Boolean,
  label: String,
  vertical: Boolean,
  onSelect: (NavItem) -> Unit,
) {
  val group = Modifier.semantics { contentDescription = label }
  val gap = LocalTokens.current.gap
  val links: ContentSlot = {
    for (item in items) {
      FilterChip(active(item), {
        onSelect(item)
      }, { Text(item.label) }, leadingIcon = item.icon, trailingIcon = item.badge, enabled = !item.disabled)
    }
  }
  if (vertical) {
    Column(group) { links() }
  } else {
    Row(group.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(gap)) { links() }
  }
}

@Composable
fun MoleculeSettingsSidebar(
  items: List<NavItem>,
  activeId: String,
  onSelect: (String) -> Unit,
  footer: ContentSlot? = null,
  ariaLabel: String = t("settingsContainer.aria.settings", "Settings"),
) {
  Column {
    NavigationLinks(items, { it.id == activeId }, ariaLabel, true) { onSelect(it.id) }
    footer?.invoke()
  }
}

@Composable
fun MoleculeSettingsSection(
  title: String,
  description: String? = null,
  footer: ContentSlot? = null,
  content: ContentSlot,
) {
  MoleculeCard {
    Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
    description?.let { Text(it) }
    content()
    footer?.invoke()
  }
}

@Composable
fun MoleculeSettingsLayout(
  sidebar: ContentSlot,
  header: ContentSlot? = null,
  content: ContentSlot,
) {
  Column {
    header?.invoke()
    AdaptiveColumns(LocalTokens.current.control * 5, true, sidebar) {
      Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) { content() }
    }
  }
}

fun navItemActive(
  pathname: String,
  to: String,
): Boolean {
  val path = pathname.lowercase()
  val target = to.lowercase()
  val end = if (target != "/" && target.endsWith("/"))target.length - 1 else target.length
  return path == target || (path.startsWith(target) && path.getOrNull(end) == '/')
}

@Composable
fun MoleculeTopNavLayout(
  appName: String,
  items: List<NavItem>,
  pathname: String,
  navigate: (String) -> Unit,
  logoTo: String = "/",
  userMenu: ContentSlot? = null,
  ariaLabel: String = t("topNavLayout.aria.primaryNavigation", "Primary navigation"),
  content: ContentSlot,
) {
  Column {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      TextButton({ navigate(logoTo) }) { Text(appName) }
      Box(Modifier.weight(1f)) {
        NavigationLinks(items, { navItemActive(pathname, it.to) }, ariaLabel, false) { navigate(it.to) }
      }
      userMenu?.invoke()
    }
    content()
  }
}

@Composable
fun MoleculeSidebarLayout(
  appName: String,
  items: List<NavItem>,
  pathname: String,
  navigate: (String) -> Unit,
  logoTo: String = "/",
  userMenu: ContentSlot? = null,
  themeToggle: ContentSlot? = null,
  ariaLabel: String = t("sidebarLayout.aria.primaryNavigation", "Primary navigation"),
  sidebarWidth: Dp = LocalTokens.current.control * 5,
  content: ContentSlot,
) {
  val selected = items.filter { pathname == it.to || pathname.startsWith(it.to + "/") }.maxByOrNull { it.to.length }?.id
  AdaptiveColumns(sidebarWidth, true, {
    Column {
      TextButton({ navigate(logoTo) }) { Text(appName) }
      NavigationLinks(items, { it.id == selected }, ariaLabel, true) {
        val same = it.to == pathname || it.to == pathname + "/"
        navigate(if (same)it.to.removeSuffix("/") + "#top" else it.to)
      }
      themeToggle?.invoke()
      userMenu?.invoke()
    }
  }, content)
}
