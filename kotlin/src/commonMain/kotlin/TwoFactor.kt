package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Setup material lives only while the panel is open. It is never saved in preferences. */
@Composable
fun MoleculeTwoFactorSettings(
  account: Account,
  auth: AuthClient,
) {
  val scope = rememberCoroutineScope()
  var expanded by remember(account.id, account.twoFactorEnabled) { mutableStateOf(false) }
  var setup by remember(account.id, account.twoFactorEnabled) { mutableStateOf<String?>(null) }
  var code by remember(account.id, account.twoFactorEnabled) { mutableStateOf("") }
  var failed by remember(account.id) { mutableStateOf(false) }
  var busy by remember(account.id) { mutableStateOf(false) }

  fun clear() {
    expanded = false
    setup = null
    code = ""
    failed = false
  }

  fun request(action: String) {
    if (busy)return
    busy = true
    failed = false
    scope.launch {
      try {
        val reply = auth.twoFactor(action, if (action == "setup")null else code.trim())
        if (action == "setup") {
          setup =
            reply["secret"]?.let { it as? kotlinx.serialization.json.JsonPrimitive }?.content?.takeIf { it.isNotBlank() && it != "null" }
          requireNotNull(setup)
          expanded = true
        } else {
          check(auth.user.value?.twoFactorEnabled == (action == "enable"))
          clear()
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        code = ""
        failed = true
      } finally {
        busy = false
      }
    }
  }
  Column {
    Text(t("settings.twoFactor", "Two-factor authentication"))
    if (expanded) {
      setup?.let { secret ->
        Text(t("settings.twoFactorManual", "Enter this setup key in your authenticator app."))
        Text(secret)
      }
      MoleculeInput(t("settings.twoFactorCode", "Authentication code"), code, true) { code = it }
      Button(enabled = !busy && code.isNotBlank(), onClick = { request(if (account.twoFactorEnabled)"disable" else "enable") }) {
        Text(if (account.twoFactorEnabled)t("settings.twoFactorDisable", "Disable") else t("settings.twoFactorVerify", "Verify & enable"))
      }
      TextButton(enabled = !busy, onClick = { clear() }) { Text(t("common.cancel", "Cancel")) }
    } else {
      TextButton(enabled = !busy, onClick = { if (account.twoFactorEnabled)expanded = true else request("setup") }) {
        Text(
          if (account.twoFactorEnabled) {
            t("settings.twoFactorDisableTitle", "Disable two-factor authentication")
          } else {
            t("settings.twoFactorEnableTitle", "Enable two-factor authentication")
          },
        )
      }
    }
    if (failed)Text(t("auth.error.requestFailed", "Request failed"))
  }
}
