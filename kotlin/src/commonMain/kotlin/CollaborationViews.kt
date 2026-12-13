package dev.molecule
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
fun MoleculeParticipantTile(
  name: String,
  video: ContentSlot? = null,
  avatar: ContentSlot? = null,
  audioEnabled: Boolean = true,
  handRaised: Boolean = false,
  speaking: Boolean = false,
  isLocal: Boolean = false,
) {
  val tokens = LocalTokens.current
  val outline = if (speaking) Modifier.border(tokens.gap / 4, tokens.color("success")) else Modifier
  Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).then(outline)) {
    Box(Modifier.align(Alignment.Center)) { (video ?: avatar)?.invoke() }
    FlowRow(Modifier.align(Alignment.BottomStart).padding(tokens.gap), horizontalArrangement = Arrangement.spacedBy(tokens.gap / 2)) {
      Text(if (isLocal) name + " " + t("call.label.you", "(you)") else name)
      if (!audioEnabled) Text(t("call.aria.muted", "Muted"))
      if (handRaised) Text(t("call.aria.handRaised", "Hand raised"))
      if (speaking) Text(t("call.aria.speaking", "Speaking"))
    }
  }
}

@Composable
fun MoleculeVideoCallControls(
  audioEnabled: Boolean,
  onToggleAudio: () -> Unit,
  videoEnabled: Boolean,
  onToggleVideo: () -> Unit,
  onLeave: () -> Unit,
  screenSharing: Boolean = false,
  onToggleScreenShare: (() -> Unit)? = null,
  extraControls: ContentSlot? = null,
) {
  FlowRow(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    FilterChip(!audioEnabled, onToggleAudio, { Text(if (audioEnabled) t("call.aria.mute", "Mute") else t("call.aria.unmute", "Unmute")) })
    FilterChip(!videoEnabled, onToggleVideo, {
      Text(if (videoEnabled) t("call.aria.disableVideo", "Stop video") else t("call.aria.enableVideo", "Start video"))
    })
    if (onToggleScreenShare !=
      null
    ) {
      FilterChip(screenSharing, onToggleScreenShare, {
        Text(if (screenSharing) t("call.aria.stopSharing", "Stop sharing") else t("call.aria.shareScreen", "Share screen"))
      })
    }
    extraControls?.invoke()
    Button(
      onLeave,
      colors =
        ButtonDefaults.buttonColors(
          containerColor = MaterialTheme.colorScheme.error,
          contentColor = MaterialTheme.colorScheme.onError,
        ),
    ) {
      Text(t("call.leave", "Leave"))
    }
  }
}

@Composable
fun MoleculeWikiPageHeader(
  title: String,
  breadcrumb: ContentSlot? = null,
  version: String? = null,
  updatedAt: String? = null,
  updatedBy: String? = null,
  tags: ContentSlot? = null,
  onEdit: (() -> Unit)? = null,
  onHistory: (() -> Unit)? = null,
  extraActions: ContentSlot? = null,
) {
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    breadcrumb?.invoke()
    MoleculeDetailHeader(title, actions = {
      if (onEdit != null) TextButton(onEdit) { Text(t("wiki.edit", "Edit")) }
      if (onHistory != null) TextButton(onHistory) { Text(t("wiki.history", "History")) }
      extraActions?.invoke()
    }, meta = {
      FlowRow(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
        version?.let { Text(it) }
        updatedAt?.let { Text(t("wiki.updatedAt", "Updated") + " " + it) }
        updatedBy?.let { Text(it) }
        tags?.invoke()
      }
    })
  }
}

@Composable
fun MoleculeNewsletterSignup(
  onSubscribe: suspend (String) -> Unit,
  title: ContentSlot? = null,
  description: ContentSlot? = null,
  placeholder: String? = null,
  buttonLabel: String? = null,
  successContent: ContentSlot? = null,
  inline: Boolean = true,
) {
  var address by remember { mutableStateOf("") }
  var sending by remember { mutableStateOf(false) }
  var submitted by remember { mutableStateOf(false) }
  var failure by remember { mutableStateOf<String?>(null) }
  val scope = rememberCoroutineScope()
  val fallback = t("newsletter.error.subscriptionFailed", "Subscription failed")
  val invalid = t("newsletter.error.invalidEmail", "Enter a valid email address")
  val gap = LocalTokens.current.gap
  if (submitted && successContent != null) {
    successContent()
    return
  }
  val field: @Composable (Modifier) -> Unit = { modifier ->
    OutlinedTextField(address, {
      address = it
    }, modifier, singleLine = true, enabled = !sending, label = { Text(t("newsletter.label.email", "Email")) }, placeholder = {
      Text(placeholder ?: t("newsletter.placeholder", "Your email"))
    }, isError = failure != null)
  }
  val submit: ContentSlot = {
    Button(enabled = !sending, onClick = {
      val value = address.trim()
      if (!Regex("""[^@\s]+@[^@\s]+""").matches(value)) {
        failure = invalid
      } else if (!sending) {
        sending = true
        failure = null
        scope.launch {
          try {
            onSubscribe(value)
            submitted = true
            address = ""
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
      Text(if (sending) t("newsletter.subscribing", "Subscribing…") else buttonLabel ?: t("newsletter.subscribe", "Subscribe"))
    }
  }
  Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    title?.invoke()
    description?.invoke()
    if (inline) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap / 2), verticalAlignment = Alignment.CenterVertically) {
        field(Modifier.weight(1f))
        submit()
      }
    } else {
      field(Modifier.fillMaxWidth())
      submit()
    }
    failure?.let { Text(it, Modifier.semantics { liveRegion = LiveRegionMode.Assertive }, color = MaterialTheme.colorScheme.error) }
  }
}
