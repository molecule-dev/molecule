package dev.molecule
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
fun MoleculeInlineEdit(
  value: String,
  multiline: Boolean = false,
  renderRead: (@Composable (String) -> Unit)? = null,
  placeholder: String? = null,
  onSubmit: suspend (String) -> Unit,
) {
  var draft by remember(value) { mutableStateOf(value) }
  var editing by remember { mutableStateOf(false) }
  var saving by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }
  val focus = remember { FocusRequester() }
  val scope = rememberCoroutineScope()

  fun cancel() {
    if (!saving) {
      draft = value
      editing = false
      failed = false
    }
  }

  fun save() {
    if (saving)return
    saving = true
    val next = draft
    scope.launch {
      try {
        onSubmit(next)
        editing = false
        failed = false
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (ex: Exception) {
        failed = true
      } finally {
        saving = false
      }
    }
  }
  if (!editing) {
    TextButton({ editing = true }) {
      if (renderRead != null) {
        renderRead(value)
      } else {
        Text(value.ifBlank { placeholder ?: t("inlineEdit.empty", "Click to edit") })
      }
    }
    return
  }
  LaunchedEffect(Unit) { focus.requestFocus() }
  val label = placeholder ?: t("inlineEdit.aria.edit", "Edit")
  Column {
    OutlinedTextField(
      draft,
      { draft = it },
      Modifier.focusRequester(focus).semantics { contentDescription = label }.onPreviewKeyEvent {
        when {
          it.type != KeyEventType.KeyDown -> false
          it.key == Key.Escape -> {
            cancel()
            true
          }
          it.key == Key.Enter && (!multiline || it.isCtrlPressed || it.isMetaPressed) -> {
            save()
            true
          }
          else -> false
        }
      },
      enabled = !saving,
      singleLine = !multiline,
      keyboardActions = KeyboardActions(onDone = { save() }),
    )
    if (failed)Text(t("inlineEdit.error", "Could not save changes"), color = MaterialTheme.colorScheme.error)
    Row {
      TextButton({ cancel() }, enabled = !saving) { Text(t("inlineEdit.cancel", "Cancel")) }
      Button({ save() }, enabled = !saving) {
        Text(if (saving)t("inlineEdit.saving", "Saving…") else t("inlineEdit.save", "Save"))
      }
    }
  }
}

@Composable
fun MoleculeTagInput(
  value: List<String>,
  onChange: (List<String>) -> Unit,
  placeholder: String = t("tagInput.placeholder", "Add a tag…"),
  maxTags: Int = Int.MAX_VALUE,
  normalize: (String, List<String>) -> String? = { raw, tags -> raw.trim().takeIf { it.isNotEmpty() && it !in tags } },
) {
  var draft by remember { mutableStateOf(TextFieldValue()) }
  var focused by remember { mutableStateOf(false) }

  fun commit() {
    val raw = draft.text
    if (raw.isBlank())return
    draft = TextFieldValue()
    if (value.size >= maxTags)return
    val tag = normalize(raw, value) ?: return
    onChange(value + tag)
  }
  FlowRow {
    value.forEachIndexed { index, tag ->
      val label = t("tagChip.remove", "Remove") + " " + tag
      TextButton({ onChange(value.filterIndexed { i, _ -> i != index }) }, Modifier.semantics { contentDescription = label }) {
        Text(tag)
        Text(t("tagChip.removeGlyph", "×"))
      }
    }
  }
  OutlinedTextField(
    draft,
    { draft = it },
    Modifier
      .onFocusChanged {
        if (focused && !it.isFocused)commit()
        focused = it.isFocused
      }.onPreviewKeyEvent {
        when {
          it.type != KeyEventType.KeyDown || it.isCtrlPressed || it.isMetaPressed || it.isAltPressed || draft.composition != null -> false
          it.key == Key.Enter -> {
            commit()
            true
          }
          (it.key == Key.Comma || (it.key == Key.Tab && !it.isShiftPressed)) && draft.text.isNotBlank() -> {
            commit()
            true
          }
          it.key == Key.Backspace && draft.text.isEmpty() && value.isNotEmpty() -> {
            onChange(value.dropLast(1))
            true
          }
          else -> false
        }
      },
    singleLine = true,
    label = { Text(placeholder) },
    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
    keyboardActions = KeyboardActions(onDone = { commit() }),
  )
}
