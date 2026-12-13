package dev.molecule
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign

enum class JoinAlphabet { Numeric, Letters, Alphanumeric }

fun sanitizeCode(
  raw: String,
  alphabet: JoinAlphabet,
): String =
  raw
    .filter {
      (it in '0'..'9' && alphabet != JoinAlphabet.Letters) || ((it in 'A'..'Z' || it in 'a'..'z') && alphabet != JoinAlphabet.Numeric)
    }.uppercase()

@Composable
fun MoleculeJoinCode(
  length: Int = 6,
  value: String? = null,
  defaultValue: String = "",
  alphabet: JoinAlphabet = JoinAlphabet.Alphanumeric,
  disabled: Boolean = false,
  autoSubmit: Boolean = true,
  onChange: (String) -> Unit = {},
  onComplete: (String) -> Unit = {},
) {
  require(length > 0)
  var internal by remember { mutableStateOf(sanitizeCode(defaultValue, alphabet).take(length)) }
  val code = sanitizeCode(value ?: internal, alphabet).take(length)
  val slots = remember(length) { List(length) { FocusRequester() } }
  var completed by remember { mutableStateOf<String?>(null) }
  LaunchedEffect(code, autoSubmit, length) {
    if (autoSubmit) {
      if (code.length != length) {
        completed = null
      } else if (code != completed) {
        completed = code
        onComplete(code)
      }
    }
  }

  fun commit(text: String) {
    val next = text.take(length)
    if (value == null)internal = next
    onChange(next)
  }
  val tokens = LocalTokens.current
  val label = t("joinCode.label", "Join code")
  Row(
    Modifier.semantics { contentDescription = label }.horizontalScroll(rememberScrollState()),
    horizontalArrangement =
      Arrangement.spacedBy(tokens.gap / 2),
  ) {
    repeat(length) { i ->
      val description = t("joinCode.slotAriaLabel", "Join code character {{position}}", mapOf("position" to (i + 1).toString()))
      val current = code.getOrNull(i)?.toString().orEmpty()
      val modifier =
        Modifier.width(tokens.control).focusRequester(slots[i]).semantics { contentDescription = description }.onPreviewKeyEvent { event ->
          if (event.type != KeyEventType.KeyDown || disabled)return@onPreviewKeyEvent false
          when {
            event.key == Key.Backspace && current.isEmpty() && i > 0 -> {
              commit(code.take(i - 1) + code.drop(i))
              slots[i - 1].requestFocus()
              true
            }
            event.key == Key.DirectionLeft && i > 0 -> {
              slots[i - 1].requestFocus()
              true
            }
            event.key == Key.DirectionRight && i < length - 1 -> {
              slots[i + 1].requestFocus()
              true
            }
            else -> false
          }
        }
      OutlinedTextField(
        current,
        { text ->
          val input = sanitizeCode(text, alphabet)
          val before = code.take(i)
          val after = if (text.length > 1)"" else code.drop(i + 1)
          commit(before + input + after)
          if (input.isNotEmpty())slots[(before.length + input.length).coerceAtMost(length - 1)].requestFocus()
        },
        modifier = modifier,
        singleLine = true,
        enabled = !disabled,
        textStyle =
          androidx.compose.material3.MaterialTheme.typography.bodyLarge
            .copy(textAlign = TextAlign.Center),
        keyboardOptions =
          KeyboardOptions(
            keyboardType =
              if (alphabet ==
                JoinAlphabet.Numeric
              ) {
                KeyboardType.Number
              } else {
                KeyboardType.Text
              },
          ),
      )
    }
  }
}
