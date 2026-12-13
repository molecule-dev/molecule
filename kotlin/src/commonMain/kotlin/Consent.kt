package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics

data class CookieCategory(
  val id: String,
  val label: String,
  val description: String? = null,
  val required: Boolean = false,
  val defaultEnabled: Boolean = false,
)

@Composable
fun MoleculeCookieBanner(
  categories: List<CookieCategory> = emptyList(),
  onAcceptAll: () -> Unit = {},
  onRejectAll: () -> Unit = {},
  onSave: ((Map<String, Boolean>) -> Unit)? = null,
  title: String = t("cookieBanner.title", "Cookie preferences"),
  description: String = t("cookieBanner.description", "We use cookies to improve your experience and analyse traffic."),
  policyHref: String? = null,
  visible: Boolean = true,
  onDismiss: () -> Unit = {},
) {
  require(categories.distinctBy { it.id }.size == categories.size)
  var expanded by remember { mutableStateOf(false) }
  var choices by remember(categories) { mutableStateOf(categories.associate { it.id to (it.required || it.defaultEnabled) }) }
  if (!visible)return
  val gap = LocalTokens.current.gap
  val uri = LocalUriHandler.current
  MoleculeCard {
    Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(gap)) {
      Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
      Text(description)
      if (policyHref != null) {
        TextButton({ uri.openUri(policyHref) }) { Text(t("cookieBanner.learnMore", "Learn more")) }
      }
      if (expanded) {
        for (category in categories) {
          Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
              Text(category.label)
              category.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
            }
            Switch(choices.getValue(category.id), { value ->
              if (!category.required)choices = choices + (category.id to value)
            }, Modifier.semantics { contentDescription = category.label }, enabled = !category.required)
          }
        }
      }
      FlowRow(horizontalArrangement = Arrangement.spacedBy(gap)) {
        if (categories.isNotEmpty()) {
          TextButton({ expanded = !expanded }) {
            val label = if (expanded)t("cookieBanner.hideDetails", "Hide details") else t("cookieBanner.customize", "Customize")
            Text(label)
          }
        }
        OutlinedButton({
          onRejectAll()
          onDismiss()
        }) { Text(t("cookieBanner.reject", "Reject all")) }
        if (expanded && categories.isNotEmpty() && onSave != null) {
          OutlinedButton({
            onSave(choices.toMap())
            onDismiss()
          }) { Text(t("cookieBanner.save", "Save preferences")) }
        }
        Button({
          onAcceptAll()
          onDismiss()
        }) { Text(t("cookieBanner.accept", "Accept all")) }
      }
    }
  }
}
