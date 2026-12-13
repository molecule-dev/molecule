package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

const val DEFAULT_AUTH_FORM_STATE_KEY = "molecule.auth.form-state"

/** Store public form fields only. Passwords and challenge codes belong to the active form. */
class AuthFormState(
  private val storage: Storage = MemoryStorage(),
  private val key: String = DEFAULT_AUTH_FORM_STATE_KEY,
  initial: Map<String, String> = emptyMap(),
  private val onError: (Exception) -> Unit = {},
) {
  private fun permitted(fields: Map<String, String>) =
    fields.filterKeys { !sensitive(it) && it.lowercase() !in setOf("otp", "pin", "passphrase") }

  var fields by mutableStateOf(permitted(initial))
    private set
  var hydrated by mutableStateOf(false)
    private set

  init {
    try {
      val value = storage.get(key)
      if (value != null) {
        val saved =
          Json
            .parseToJsonElement(value)
            .jsonObject
            .mapNotNull { (name, raw) ->
              if (raw is JsonPrimitive && raw.isString) name to raw.content else null
            }.toMap()
        fields = permitted(saved) + fields
      }
    } catch (e: Exception) {
      onError(e)
    } finally {
      hydrated = true
    }
  }

  fun patchFields(patch: Map<String, String>) {
    fields = fields + permitted(patch)
    try {
      storage.put(key, JsonObject(fields.mapValues { JsonPrimitive(it.value) }).toString())
    } catch (e: Exception) {
      onError(e)
    }
  }

  fun setField(
    name: String,
    value: String,
  ) = patchFields(mapOf(name to value))

  fun clear() {
    fields = emptyMap()
    try {
      storage.remove(key)
    } catch (e: Exception) {
      onError(e)
    }
  }
}

val LocalAuthForm = staticCompositionLocalOf<AuthFormState> { error("An auth form state provider is required") }

@Composable
fun MoleculeAuthHeading(
  heading: String,
  subheading: String? = null,
  eyebrow: String? = null,
) {
  eyebrow?.let { Text(it, style = MaterialTheme.typography.labelLarge) }
  Text(heading, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
  subheading?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
}

@Composable
fun MoleculeAuthShell(
  heading: String,
  subheading: String? = null,
  form: AuthFormState = androidx.compose.runtime.remember { AuthFormState() },
  centered: Boolean = true,
  brand: (@Composable () -> Unit)? = null,
  decoration: (@Composable () -> Unit)? = null,
  footer: (@Composable () -> Unit)? = null,
  backTo: String = "/",
  onBack: ((String) -> Unit)? = null,
  content: @Composable () -> Unit,
) {
  val tokens = LocalTokens.current
  CompositionLocalProvider(LocalAuthForm provides form) {
    Box(Modifier.fillMaxSize(), contentAlignment = if (centered) Alignment.Center else Alignment.TopCenter) {
      decoration?.invoke()
      Column(
        Modifier.widthIn(max = tokens.width).verticalScroll(rememberScrollState()).padding(tokens.gap),
        verticalArrangement = Arrangement.spacedBy(tokens.gap),
      ) {
        onBack?.let { action -> TextButton({ action(backTo) }) { Text(t("auth.shell.back", "Back")) } }
        brand?.invoke()
        MoleculeCard {
          MoleculeAuthHeading(heading, subheading)
          content()
        }
        footer?.invoke()
      }
    }
  }
}

@Composable
fun MoleculeAuthShellSplit(
  panel: @Composable () -> Unit,
  content: @Composable () -> Unit,
  modifier: Modifier = Modifier,
  form: AuthFormState = androidx.compose.runtime.remember { AuthFormState() },
) {
  val tokens = LocalTokens.current
  CompositionLocalProvider(LocalAuthForm provides form) {
    androidx.compose.foundation.layout.Row(
      modifier.fillMaxSize().padding(tokens.gap),
      horizontalArrangement = Arrangement.spacedBy(tokens.gap),
    ) {
      Box(Modifier.weight(1f)) { panel() }
      Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = tokens.width).verticalScroll(rememberScrollState())) {
          MoleculeCard { content() }
        }
      }
    }
  }
}
