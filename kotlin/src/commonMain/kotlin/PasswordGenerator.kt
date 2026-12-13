package dev.molecule
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

internal expect fun secureIndex(bound: Int): Int

data class PasswordCharset(
  val uppercase: Boolean = true,
  val lowercase: Boolean = true,
  val digits: Boolean = true,
  val symbols: Boolean = true,
  val noSimilar: Boolean = false,
  val noAmbiguous: Boolean = false,
) {
  fun pool(): String {
    val lower = "abcdefghijklmnopqrstuvwxyz"
    val numbers = "0123456789"
    return buildString {
      if (uppercase) append(lower.uppercase())
      if (lowercase) append(lower)
      if (digits) append(numbers)
      if (symbols) append("!@#$%^&*()-_=+[]{};:,.<>/?")
    }.ifEmpty { lower + numbers }.filterNot { (noSimilar && it in "0Oo1lI") || (noAmbiguous && it in " '\"\u0060~") }
  }
}

fun generatePassword(
  length: Int = 20,
  charset: PasswordCharset = PasswordCharset(),
): String {
  val pool = charset.pool()
  return buildString { repeat(length.coerceIn(8, 64)) { append(pool[secureIndex(pool.length)]) } }
}

@Composable
fun MoleculePasswordGenerator(
  clipboard: Clipboard,
  defaultLength: Int = 20,
  defaultCharset: PasswordCharset = PasswordCharset(),
  autoCopy: Boolean = false,
  ariaLabel: String? = null,
  onPick: ((String) -> Unit)? = null,
) {
  var length by remember { mutableIntStateOf(defaultLength.coerceIn(8, 64)) }
  var options by remember { mutableStateOf(defaultCharset) }
  var password by remember(autoCopy) { mutableStateOf(generatePassword(length, options)) }
  var copied by remember { mutableStateOf(false) }
  var attempt by remember { mutableIntStateOf(0) }
  val scope = rememberCoroutineScope()

  fun copy(value: String) {
    val request = ++attempt
    copied = false
    scope.launch {
      try {
        clipboard.write(value)
        if (attempt == request && value == password) copied = true
        delay(1500)
        if (attempt == request) copied = false
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        if (attempt == request) copied = false
      }
    }
  }
  LaunchedEffect(autoCopy) {
    copied = false
    if (autoCopy) copy(password)
  }

  fun regenerate() {
    copied = false
    password = generatePassword(length, options)
    if (autoCopy) copy(password)
  }

  @Composable
  fun toggle(
    key: String,
    fallback: String,
    checked: Boolean,
    update: (Boolean) -> PasswordCharset,
  ) {
    Row(
      Modifier.toggleable(checked, role = Role.Checkbox) {
        options = update(it)
        regenerate()
      },
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Checkbox(checked, null)
      Text(t("password-generator.toggle." + key, fallback))
    }
  }
  val readout = t("password-generator.readoutLabel", "Generated password")
  val slider = t("password-generator.lengthLabel", "Password length")
  Column(Modifier.semantics { if (ariaLabel != null) contentDescription = ariaLabel }) {
    Text(password, Modifier.semantics { contentDescription = readout }, fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace)
    FlowRow {
      Button({ copy(password) }) { Text(if (copied) t("password-generator.copied", "Copied!") else t("password-generator.copy", "Copy")) }
      TextButton({ regenerate() }) { Text(t("password-generator.regenerate", "Regenerate")) }
    }
    Text(t("password-generator.length", "Length: {{length}}", mapOf("length" to length.toString())))
    Slider(length.toFloat(), {
      if (it.roundToInt() !=
        length
      ) {
        length = it.roundToInt()
        regenerate()
      }
    }, Modifier.semantics { contentDescription = slider }, valueRange = 8f..64f, steps = 55)
    toggle("uppercase", "Uppercase (A-Z)", options.uppercase) { options.copy(uppercase = it) }
    toggle("lowercase", "Lowercase (a-z)", options.lowercase) { options.copy(lowercase = it) }
    toggle("digits", "Digits (0-9)", options.digits) { options.copy(digits = it) }
    toggle("symbols", "Symbols (!@#…)", options.symbols) { options.copy(symbols = it) }
    toggle("noSimilar", "Skip similar (0/O/1/l/I)", options.noSimilar) { options.copy(noSimilar = it) }
    toggle("noAmbiguous", "Skip ambiguous characters", options.noAmbiguous) { options.copy(noAmbiguous = it) }
    if (onPick != null) Button({ onPick(password) }) { Text(t("password-generator.pick", "Use this password")) }
  }
}
