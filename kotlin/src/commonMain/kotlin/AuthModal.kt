package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import io.ktor.http.Url
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

enum class AuthMode { Login, Signup }

val DEFAULT_AUTH_PATHS: Map<String, AuthMode> = mapOf("/login" to AuthMode.Login, "/signup" to AuthMode.Signup)
val DEFAULT_UPGRADE_PATHS: Set<String> = setOf("/pricing", "/billing")

fun authModeForHref(
  href: String?,
  authPaths: Map<String, AuthMode> = DEFAULT_AUTH_PATHS,
): AuthMode? {
  if (href.isNullOrBlank()) return null
  val path =
    if (href.startsWith('/')) {
      href.substringBefore('?').substringBefore('#')
    } else {
      runCatching { Url(href).encodedPath }.getOrNull() ?: return null
    }
  return authPaths[path]
}

fun upgradePathForHref(
  href: String?,
  upgrades: Set<String> = DEFAULT_UPGRADE_PATHS,
): String? {
  if (href.isNullOrBlank()) return null
  val path =
    if (href.startsWith('/')) {
      href.substringBefore('?').substringBefore('#')
    } else {
      runCatching { Url(href).encodedPath }.getOrNull() ?: return null
    }
  return path.takeIf { it in upgrades }
}

class AuthInterception(
  private val authPaths: Map<String, AuthMode> = DEFAULT_AUTH_PATHS,
  private val upgrades: Set<String> = DEFAULT_UPGRADE_PATHS,
) {
  var mode by mutableStateOf<AuthMode?>(null)
    private set
  var upgrade by mutableStateOf<String?>(null)
    private set

  fun intercept(
    href: String?,
    signedIn: Boolean,
  ): Boolean {
    if (signedIn || href.isNullOrBlank()) return false
    val path =
      if (href.startsWith('/')) {
        href.substringBefore('?').substringBefore('#')
      } else {
        runCatching { Url(href).encodedPath }.getOrNull()
          ?: return false
      }
    val selected = authPaths[path] ?: if (path in upgrades) AuthMode.Signup else return false
    upgrade = path.takeIf { it in upgrades }
    mode = selected
    return true
  }

  fun close() {
    mode = null
    upgrade = null
  }

  fun complete(onUpgrade: (String) -> Unit) {
    val pending = upgrade
    close()
    pending?.let(onUpgrade)
  }
}

@Composable
fun MoleculeAuthModal(
  open: Boolean,
  client: AuthClient,
  onClose: () -> Unit,
  initialMode: AuthMode = AuthMode.Login,
  onBeforeAuth: () -> Unit = {},
  onAuthenticated: suspend (Account) -> Unit = {},
  captcha: (@Composable () -> Unit)? = null,
  captchaSolved: Boolean = true,
  providers: List<String> = emptyList(),
  oauth: (suspend (String) -> Unit)? = null,
) {
  if (!open) return
  val scope = rememberCoroutineScope()
  var mode by remember(initialMode) { mutableStateOf(initialMode) }
  var name by remember { mutableStateOf("") }
  var email by remember { mutableStateOf("") }
  var password by remember { mutableStateOf("") }
  var code by remember { mutableStateOf("") }
  var busy by remember { mutableStateOf(false) }
  var challenge by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }
  var success by remember { mutableStateOf<Account?>(null) }
  val signup = mode == AuthMode.Signup

  suspend fun finish() {
    val account = checkNotNull(client.user.value)
    success = account
    password = ""
    code = ""
    try {
      coroutineScope {
        launch { delay(1000) }
        try {
          onAuthenticated(account)
        } catch (e: CancellationException) {
          throw e
        } catch (_: Exception) {
          // An optional callback failure does not invalidate the authenticated session.
        }
      }
    } finally {
      onClose()
    }
  }

  fun submit() {
    if (busy || (signup && !captchaSolved)) return
    busy = true
    failed = false
    scope.launch {
      try {
        onBeforeAuth()
        val done =
          if (signup) {
            client.signup(
              name.trim(),
              email.trim(),
              password,
            )
          } else {
            client.login(email.trim(), password, code.takeIf { challenge })
          }
        if (done) {
          finish()
        } else {
          challenge = true
          busy = false
        }
      } catch (e: CancellationException) {
        throw e
      } catch (_: Exception) {
        failed = true
        busy = false
      }
    }
  }
  AlertDialog(onDismissRequest = { if (!busy) onClose() }, title = {
    Text(if (signup) t("auth.modal.signupTitle", "Create your account") else t("auth.modal.loginTitle", "Log in"))
  }, confirmButton = {}, dismissButton = {
    TextButton(onClick = onClose, enabled = !busy) { Text(t("common.cancel", "Cancel")) }
  }, text = {
    Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
      val account = success
      if (account != null) {
        Text(if (signup) t("auth.modal.signedUp", "Signed up!") else t("auth.modal.loggedIn", "Logged in!"))
        Text(t("auth.modal.loggedInAs", "Logged in as {{who}}", mapOf("who" to account.name.ifBlank { account.email })))
      } else {
        if (signup) MoleculeInput(t("auth.username", "Username"), name) { name = it }
        MoleculeInput(t("auth.login.email", "Email"), email) { email = it }
        MoleculeInput(t("auth.login.password", "Password"), password, true) { password = it }
        if (challenge) MoleculeInput(t("auth.login.twoFactor", "Two-factor code"), code, true) { code = it }
        if (signup) captcha?.invoke()
        if (failed) Text(t("auth.modal.error", "Unable to authenticate"), color = MaterialTheme.colorScheme.error)
        Button(onClick = { submit() }, modifier = Modifier.fillMaxWidth(), enabled = !busy && (!signup || captchaSolved)) {
          Text(
            when {
              busy -> t("auth.modal.working", "Just a moment…")
              signup -> t("auth.login.signUp", "Sign up")
              else -> t("auth.login.logIn", "Log in")
            },
          )
        }
        if (providers.isNotEmpty() && oauth != null && !busy) {
          MoleculeOAuthDivider()
          MoleculeOAuthButtons(providers, onSelect = { provider ->
            onBeforeAuth()
            oauth(provider)
            checkNotNull(client.user.value)
          }, onSuccess = {
            busy = true
            scope.launch { finish() }
          }, onFailure = { _, _ -> failed = true })
        }
        TextButton(enabled = !busy, onClick = {
          mode = if (signup) AuthMode.Login else AuthMode.Signup
          code = ""
          failed = false
          challenge = false
        }) {
          Text(
            if (signup) {
              t(
                "auth.modal.haveAccount",
                "Already have an account? Log in",
              )
            } else {
              t("auth.modal.needAccount", "Don't have an account? Sign up")
            },
          )
        }
      }
    }
  })
}
