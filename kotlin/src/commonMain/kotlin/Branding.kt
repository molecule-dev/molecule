package dev.molecule
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException

@Composable
fun MoleculeAppHeader(
  title: String,
  onNavigate: (String) -> Unit,
  brandTo: String = "/",
  logo: ContentSlot? = null,
  links: List<NavItem> = emptyList(),
  label: String = t("navChrome.aria.main", "Main"),
  userMenu: ContentSlot? = null,
  themeToggle: ContentSlot? = null,
  extraActions: ContentSlot? = null,
) {
  val gap = LocalTokens.current.gap
  Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
    Row(
      Modifier.clickable(role = Role.Button) {
        onNavigate(brandTo)
      },
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(gap),
    ) {
      logo?.invoke()
      Text(title, style = MaterialTheme.typography.titleLarge)
    }
    Row(Modifier.weight(1f).semantics { contentDescription = label }.horizontalScroll(rememberScrollState())) {
      for (link in links) {
        TextButton(onClick = { onNavigate(link.to) }, enabled = !link.disabled) {
          link.icon?.invoke()
          Text(link.label)
        }
      }
    }
    extraActions?.invoke()
    themeToggle?.invoke()
    userMenu?.invoke()
  }
}

enum class LegalDocument { Privacy, Terms }

@Composable
fun MoleculeAppFooter(
  appName: String,
  aboutHref: String,
  onNavigate: (String) -> Unit,
  onLanguage: (Language) -> Unit,
  version: String = "1.0.0",
  routeLegal: Boolean = false,
  privacyTo: String = "/privacy",
  termsTo: String = "/terms",
  loadContent: suspend (LegalDocument) -> String = { "" },
) {
  var languages by remember { mutableStateOf<List<Language>>(emptyList()) }
  LaunchedEffect(Unit) { languages = dev.molecule.languages() }
  var selected by remember { mutableStateOf<LegalDocument?>(null) }
  val privacy = t("footer.privacyPolicy", "Privacy Policy")
  val terms = t("footer.termsOfService", "Terms of Service")
  val language = t("footer.language", "Language")
  val notConfigured = t("footer.notConfigured", "This content has not been configured yet. The app owner must provide it.")
  Column(Modifier.fillMaxWidth()) {
    Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
      TextButton({ onNavigate(aboutHref) }) { Text(t("footer.about", "About {{appName}}", mapOf("appName" to appName))) }
      TextButton({ if (routeLegal) onNavigate(privacyTo) else selected = LegalDocument.Privacy }) { Text(privacy) }
      TextButton({ if (routeLegal) onNavigate(termsTo) else selected = LegalDocument.Terms }) { Text(terms) }
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
      MoleculeSelect(language, languages.map { it.name }) { onLanguage(languages[it]) }
      Text(t("footer.version", "v{{version}}", mapOf("version" to version.ifBlank { "1.0.0" })), style = MaterialTheme.typography.bodySmall)
    }
  }
  selected?.let { document ->
    var body by remember(document) { mutableStateOf<String?>(null) }
    LaunchedEffect(document, LocalStrings.current.language) {
      body =
        try {
          loadContent(document).ifBlank { notConfigured }
        } catch (
          e: CancellationException,
        ) {
          throw e
        } catch (_: Exception) {
          notConfigured
        }
    }
    AlertDialog(onDismissRequest = { selected = null }, title = { Text(if (document == LegalDocument.Terms) terms else privacy) }, text = {
      Text(body ?: t("common.loading", "Loading…"), Modifier.verticalScroll(rememberScrollState()))
    }, confirmButton = { TextButton({ selected = null }) { Text(t("common.close", "Close")) } })
  }
}
