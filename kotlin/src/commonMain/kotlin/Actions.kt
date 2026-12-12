package dev.molecule

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import kotlin.time.Clock

data class MenuAction(
  val id: String,
  val label: String,
  val icon: (@Composable () -> Unit)? = null,
  val href: String? = null,
  val disabled: Boolean = false,
  val destructive: Boolean = false,
  val divider: Boolean = false,
  val onClick: (() -> Unit)? = null,
)

private fun MenuAction.invoke(openUri: (String) -> Unit) {
  if (disabled) return
  if (href != null) {
    require(
      href.startsWith("/") ||
        href.startsWith("https://", true) ||
        href.startsWith("http://", true) ||
        href.startsWith("mailto:", true),
    )
    openUri(href)
  } else {
    onClick?.invoke()
  }
}

@Composable
fun MoleculeActionMenu(
  items: List<MenuAction>,
  modifier: Modifier = Modifier,
  alignEnd: Boolean = true,
  triggerLabel: String? = null,
  trigger: (@Composable () -> Unit)? = null,
) {
  val label = triggerLabel ?: t("actionMenu.aria.trigger", "Actions")
  val handler = LocalUriHandler.current
  var expanded by remember { mutableStateOf(false) }
  Box(modifier.fillMaxWidth(), contentAlignment = if (alignEnd) Alignment.CenterEnd else Alignment.CenterStart) {
    Box {
      TextButton({ expanded = !expanded }, Modifier.semantics { contentDescription = label }) {
        if (trigger == null) Text(label) else trigger()
      }
      DropdownMenu(expanded, { expanded = false }) {
        for (action in items) {
          DropdownMenuItem(text = {
            Text(action.label, color = if (action.destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface)
          }, onClick = {
            expanded = false
            action.invoke { handler.openUri(it) }
          }, enabled = !action.disabled, leadingIcon = action.icon)
          if (action.divider) HorizontalDivider()
        }
      }
    }
  }
}

enum class AnnouncementKind(
  val tokenKey: String,
) {
  Info("info"),
  Success("success"),
  Warning("warning"),
  Error("error"),
  Promo("primary"),
}

@Composable
fun MoleculeAnnouncementBar(
  message: String,
  modifier: Modifier = Modifier,
  icon: (@Composable () -> Unit)? = null,
  action: MenuAction? = null,
  kind: Tone = Tone.Info,
  announcementKind: AnnouncementKind? = null,
  dismissible: Boolean = true,
  visible: Boolean? = null,
  onDismiss: () -> Unit = {},
) {
  var internal by rememberSaveable { mutableStateOf(true) }
  if (!(visible ?: internal)) return
  val handler = LocalUriHandler.current
  val gap = LocalTokens.current.gap
  val resolvedColor =
    if (announcementKind == AnnouncementKind.Promo) {
      MaterialTheme.colorScheme.primaryContainer
    } else {
      LocalTokens.current.color((announcementKind?.tokenKey ?: kind.key) + "Light")
    }
  val isAssertive = announcementKind == AnnouncementKind.Error || (announcementKind == null && kind == Tone.Error)
  Surface(
    modifier.semantics {
      liveRegion = if (isAssertive) LiveRegionMode.Assertive else LiveRegionMode.Polite
    },
    color = resolvedColor,
  ) {
    Row(
      Modifier.fillMaxWidth().padding(gap),
      horizontalArrangement = Arrangement.spacedBy(gap),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      icon?.invoke()
      Text(message, Modifier.weight(1f))
      if (action != null) TextButton({ action.invoke { handler.openUri(it) } }, enabled = !action.disabled) { Text(action.label) }
      if (dismissible) {
        TextButton({
          if (visible == null) internal = false
          onDismiss()
        }) { Text(t("announcement.dismiss", "Dismiss")) }
      }
    }
  }
}

@Composable
private fun destructiveColors() =
  ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error, contentColor = MaterialTheme.colorScheme.onError)

@Composable
fun MoleculeDangerZoneSection(
  title: String,
  description: String,
  actionLabel: String,
  onAction: () -> Unit,
  modifier: Modifier = Modifier,
  loading: Boolean = false,
  disabled: Boolean = false,
  content: (@Composable () -> Unit)? = null,
) {
  Column(modifier, verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
    Text(description)
    content?.invoke()
    Button(onAction, enabled = !disabled && !loading, colors = destructiveColors()) { Text(actionLabel) }
  }
}

@Composable
fun MoleculeConfirmDialog(
  open: Boolean,
  title: String,
  description: String,
  onConfirm: () -> Unit,
  onClose: () -> Unit,
  confirmLabel: String? = null,
  cancelLabel: String? = null,
  destructive: Boolean = true,
  loading: Boolean = false,
) {
  if (!open) return
  AlertDialog(onDismissRequest = { if (!loading) onClose() }, title = { Text(title) }, text = { Text(description) }, confirmButton = {
    Button(onConfirm, enabled = !loading, colors = if (destructive) destructiveColors() else ButtonDefaults.buttonColors()) {
      Text(confirmLabel ?: t("confirm.confirm", "Confirm"))
    }
  }, dismissButton = { TextButton(onClose, enabled = !loading) { Text(cancelLabel ?: t("confirm.cancel", "Cancel")) } })
}

@Composable
private fun relativeSaveTime(seconds: Long): String {
  val (unit, value) =
    when {
      seconds < 5 -> return t("settingsActions.justNow", "just now")
      seconds < 60 -> "s" to seconds
      seconds < 3600 -> "m" to seconds / 60
      seconds < 86400 -> "h" to seconds / 3600
      else -> "d" to seconds / 86400
    }
  return t("settingsActions.ago.$unit", "{{count}}$unit ago", mapOf("count" to value.toString()))
}

/** Place in Scaffold.bottomBar to pin it below scrollable forms. */
@Composable
@OptIn(kotlin.time.ExperimentalTime::class)
fun MoleculeSettingsActionsBar(
  onSave: () -> Unit,
  modifier: Modifier = Modifier,
  onCancel: (() -> Unit)? = null,
  loading: Boolean = false,
  disabled: Boolean = false,
  savedAt: Long? = null,
  now: Long = Clock.System.now().toEpochMilliseconds(),
  failure: String? = null,
  leading: (@Composable () -> Unit)? = null,
  sticky: Boolean = true,
) {
  Surface(modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.surface) {
    Column(Modifier.fillMaxWidth()) {
      if (sticky) HorizontalDivider()
      Row(
        Modifier.fillMaxWidth().padding(LocalTokens.current.gap),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
      ) {
        Column(Modifier.weight(1f)) {
          leading?.invoke()
          if (savedAt != null) Text(t("settingsActions.saved", "Saved {{at}}", mapOf("at" to relativeSaveTime((now - savedAt) / 1000))))
          if (failure != null) Text(failure, Modifier.semantics { error(failure) }, color = MaterialTheme.colorScheme.error)
        }
        if (onCancel != null) TextButton(onCancel, enabled = !loading) { Text(t("settingsActions.cancel", "Cancel")) }
        Button(onSave, enabled = !loading && !disabled) {
          Text(if (loading) t("settingsActions.saving", "Saving…") else t("settingsActions.save", "Save changes"))
        }
      }
    }
  }
}
