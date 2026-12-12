package dev.molecule

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.TextFieldValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
private fun CopyAction(
  value: String,
  clipboard: Clipboard,
  prefix: String,
  feedbackMs: Long,
  onCopied: () -> Unit,
  onFailure: (Exception) -> Unit,
) {
  key(value) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(0) }
    LaunchedEffect(copied) {
      if (copied > 0) {
        delay(feedbackMs)
        copied = 0
      }
    }
    TextButton(enabled = !busy, onClick = {
      if (!busy) {
        busy = true
        scope.launch {
          try {
            clipboard.write(value)
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (failure: Exception) {
            copied = 0
            onFailure(failure)
            return@launch
          } finally {
            busy = false
          }
          copied++
          onCopied()
        }
      }
    }) {
      Text(
        if (copied > 0) t("$prefix.copied", "Copied!") else t("$prefix.copy", "Copy"),
        Modifier.semantics {
          liveRegion = LiveRegionMode.Polite
        },
      )
    }
  }
}

@Composable
fun MoleculeCopyLinkField(
  value: String,
  clipboard: Clipboard,
  modifier: Modifier = Modifier,
  label: String? = null,
  compact: Boolean = true,
  feedbackMs: Long = 1500,
  onCopied: () -> Unit = {},
  onFailure: (Exception) -> Unit = {},
) {
  val accessibilityLabel = label ?: t("copyLink.field", "Link")
  var field by remember(value) { mutableStateOf(TextFieldValue(value)) }
  Row(
    modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    OutlinedTextField(
      field,
      { field = it },
      Modifier.weight(1f).onFocusChanged {
        if (it.isFocused) field = field.copy(selection = TextRange(0, value.length))
      },
      readOnly = true,
      singleLine = true,
      label = {
        Text(accessibilityLabel)
      },
      textStyle = if (compact) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
    )
    CopyAction(value, clipboard, "copyLink", feedbackMs, onCopied, onFailure)
  }
}

@Composable
fun MoleculeCodeBlock(
  code: String,
  clipboard: Clipboard,
  modifier: Modifier = Modifier,
  language: String? = null,
  filename: String? = null,
  showLineNumbers: Boolean = true,
  showCopy: Boolean = true,
  onFailure: (Exception) -> Unit = {},
) {
  Column(modifier, verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    Row(
      Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
    ) {
      filename?.let { Text(it, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall) }
      language?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
      if (showCopy) CopyAction(code, clipboard, "codeBlock", 1500, {}, onFailure)
    }
    val style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace)
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
      if (showLineNumbers) {
        Text(
          (
            1..(
              1 +
                code.count {
                  it == '\n'
                }
            )
          ).joinToString("\n"),
          style = style,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
      SelectionContainer { Text(code, style = style, softWrap = false) }
    }
  }
}
