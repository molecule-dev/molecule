package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

data class EmbedValues(
  val width: String = "",
  val height: String = "",
  val theme: String = "",
) {
  companion object {
    fun pixels(
      width: Int,
      height: Int,
      theme: String = "",
    ) = EmbedValues(width.toString() + "px", height.toString() + "px", theme)
  }
}

private val substitution = Regex("""\{\{\s*(width|height|theme)\s*\}\}""")

fun substituteTemplate(
  template: String,
  values: EmbedValues = EmbedValues(),
) = substitution.replace(template) {
  when (it.groupValues[1]) {
    "width" -> values.width
    "height" -> values.height
    else -> values.theme
  }
}

@Composable
fun MoleculeEmbedSnippet(
  template: String,
  clipboard: Clipboard,
  values: EmbedValues = EmbedValues(),
  onChange: (EmbedValues) -> Unit = {},
  widthControl: Boolean = false,
  heightControl: Boolean = false,
  themeControl: Boolean = false,
  themeOptions: List<FilterOption<String>>? = null,
  language: String = "html",
  headingText: String = t("embedSnippet.heading", "Embed code"),
  eyebrow: String = t("embedSnippet.eyebrow", "Copy embed code"),
  feedbackMs: Long = 1500,
  onCopy: (String) -> Unit = {},
) {
  require(feedbackMs >= 0)
  val rendered = substituteTemplate(template, values)
  val scope = rememberCoroutineScope()
  var copies by remember(rendered) { mutableIntStateOf(0) }
  var failed by remember(rendered) { mutableStateOf(false) }
  LaunchedEffect(copies, rendered, feedbackMs) {
    if (copies > 0) {
      delay(feedbackMs)
      copies = 0
    }
  }
  val label = t("embedSnippet.aria.code", "Embed code ({{language}})", mapOf("language" to language))
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    Text(eyebrow, style = MaterialTheme.typography.labelSmall)
    Text(headingText, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
      if (widthControl) {
        OutlinedTextField(values.width, {
          onChange(values.copy(width = it))
        }, label = { Text(t("embedSnippet.controls.width", "Width")) }, singleLine = true)
      }
      if (heightControl) {
        OutlinedTextField(values.height, {
          onChange(values.copy(height = it))
        }, label = { Text(t("embedSnippet.controls.height", "Height")) }, singleLine = true)
      }
      if (themeControl || themeOptions != null) {
        val options =
          themeOptions ?: listOf(
            FilterOption("light", t("embedSnippet.theme.light", "Light")),
            FilterOption("dark", t("embedSnippet.theme.dark", "Dark")),
            FilterOption("auto", t("embedSnippet.theme.auto", "Auto")),
          )
        MoleculeSelect(
          options
            .firstOrNull {
              it.value == values.theme
            }?.label ?: t("embedSnippet.controls.theme", "Theme"),
          options.map { it.label },
        ) {
          onChange(values.copy(theme = options[it].value))
        }
      }
    }
    SelectionContainer {
      Text(rendered, Modifier.semantics { contentDescription = label }, style = MaterialTheme.typography.bodyMedium)
    }
    Button({
      scope.launch {
        try {
          clipboard.write(rendered)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          copies = 0
          failed = true
          return@launch
        }
        failed = false
        copies++
        onCopy(rendered)
      }
    }) {
      Text(if (copies > 0) t("embedSnippet.copied", "Copied!") else t("embedSnippet.copy", "Copy"))
    }
    if (failed) Text(t("embedSnippet.copyFailed", "Unable to copy"), color = MaterialTheme.colorScheme.error)
  }
}
