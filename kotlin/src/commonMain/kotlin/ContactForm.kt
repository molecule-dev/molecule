package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.window.Dialog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

data class ContactValues(
  val name: String = "",
  val email: String = "",
  val message: String = "",
) {
  val valid get() = name.isNotBlank() && message.isNotBlank() && Regex("""[^@\s]+@[^@\s]+""").matches(email)
}

@Composable
fun MoleculeContactForm(
  onSubmit: suspend (ContactValues) -> Unit,
  title: ContentSlot? = null,
  description: ContentSlot? = null,
  submitLabel: String? = null,
  successContent: ContentSlot? = null,
  extraFields: ContentSlot? = null,
) {
  val scope = rememberCoroutineScope()
  var values by remember { mutableStateOf(ContactValues()) }
  var sending by remember { mutableStateOf(false) }
  var submitted by remember { mutableStateOf(false) }
  var failure by remember { mutableStateOf<String?>(null) }
  val fallback = t("contactForm.error.submissionFailed", "Submission failed")
  if (submitted && successContent != null) {
    successContent()
    return
  }
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    title?.invoke()
    description?.invoke()
    OutlinedTextField(
      values.name,
      { values = values.copy(name = it) },
      Modifier.fillMaxWidth(),
      enabled = !sending,
      singleLine = true,
      label = { Text(t("contactForm.label.name", "Name")) },
      placeholder = { Text(t("contactForm.name", "Your name")) },
    )
    OutlinedTextField(
      values.email,
      { values = values.copy(email = it) },
      Modifier.fillMaxWidth(),
      enabled = !sending,
      singleLine = true,
      label = { Text(t("contactForm.label.email", "Email")) },
      placeholder = { Text(t("contactForm.email", "you@example.com")) },
    )
    OutlinedTextField(
      values.message,
      { values = values.copy(message = it) },
      Modifier.fillMaxWidth(),
      enabled = !sending,
      label = { Text(t("contactForm.label.message", "Message")) },
      placeholder = { Text(t("contactForm.message", "How can we help?")) },
    )
    extraFields?.invoke()
    Button(enabled = values.valid && !sending, onClick = {
      if (!sending && values.valid) {
        val request = values
        sending = true
        failure = null
        scope.launch {
          try {
            onSubmit(request)
            values = ContactValues()
            submitted = true
          } catch (cancelled: CancellationException) {
            throw cancelled
          } catch (error: Exception) {
            failure = error.message ?: fallback
          } finally {
            sending = false
          }
        }
      }
    }) {
      Text(if (sending) t("contactForm.sending", "Sending…") else submitLabel ?: t("contactForm.send", "Send message"))
    }
    failure?.let { Text(it, Modifier.semantics { liveRegion = LiveRegionMode.Assertive }, color = MaterialTheme.colorScheme.error) }
  }
}

data class OnboardingStep(
  val id: String,
  val title: String,
  val body: ContentSlot,
  val media: ContentSlot? = null,
)

@Composable
fun MoleculeOnboardingModal(
  open: Boolean,
  onClose: () -> Unit,
  steps: List<OnboardingStep>,
  onComplete: () -> Unit = {},
  allowSkip: Boolean = true,
  defaultStep: Int = 0,
) {
  if (steps.isEmpty()) return
  var step by remember(defaultStep) { mutableIntStateOf(defaultStep) }
  if (!open) return
  val index = step.coerceIn(steps.indices)
  val current = steps[index]
  val last = index == steps.lastIndex
  Dialog(onDismissRequest = onClose) {
    MoleculeCard {
      Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
        current.media?.invoke()
        Text(current.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
        current.body()
        Text(t("onboarding.step", "{{step}} / {{total}}", mapOf("step" to (index + 1).toString(), "total" to steps.size.toString())))
        FlowRow {
          if (allowSkip && !last) TextButton(onClose) { Text(t("onboarding.skip", "Skip")) }
          if (index > 0) TextButton({ step = index - 1 }) { Text(t("onboarding.back", "Back")) }
          Button({
            if (last) {
              onComplete()
              onClose()
            } else {
              step = index + 1
            }
          }) {
            Text(if (last) t("onboarding.done", "Get started") else t("onboarding.next", "Next"))
          }
        }
      }
    }
  }
}
