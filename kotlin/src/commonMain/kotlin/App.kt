package dev.molecule

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
fun MoleculeButton(
  label: String,
  onClick: () -> Unit,
) {
  Button(onClick, Modifier.fillMaxWidth().height(LocalTokens.current.control)) { Text(label) }
}

@Composable
fun MoleculeInput(
  label: String,
  value: String,
  secret: Boolean = false,
  change: (String) -> Unit,
) {
  OutlinedTextField(
    value,
    change,
    Modifier.fillMaxWidth().height(LocalTokens.current.control),
    singleLine = true,
    label = { Text(label) },
    visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
  )
}

@Composable
private fun field(
  key: String,
  secret: Boolean = false,
  initial: String = "",
): String {
  var value by remember(initial) { mutableStateOf(initial) }
  MoleculeInput(t(key), value, secret) { value = it }
  return value
}

@Composable
fun MoleculeSignupForm(submit: (String, String, String) -> Unit) {
  val username = field("auth.username")
  val email = field("auth.login.email")
  val password = field("auth.login.password", true)
  MoleculeButton(t("auth.signup.createAccount")) { submit(username.trim(), email.trim(), password) }
}

@Composable
fun MoleculeLoginForm(
  challenge: Boolean,
  submit: (String, String, String?) -> Unit,
) {
  val email = field("auth.login.email")
  val password = field("auth.login.password", true)
  val token = if (challenge) field("auth.login.twoFactor") else null
  MoleculeButton(t("auth.login.logIn")) { submit(email.trim(), password, token) }
}

@Composable
fun MoleculeForgotPassword(submit: (String) -> Unit) {
  val email = field("auth.forgotPassword.email")
  MoleculeButton(t("auth.forgotPassword.sendResetLink")) { submit(email.trim()) }
}

@Composable
fun MoleculeResetPassword(
  initialToken: String = "",
  submit: (String, String) -> Unit,
) {
  val token = field("auth.resetPassword.token", true, initialToken)
  val password = field("auth.resetPassword.newPassword", true)
  MoleculeButton(t("auth.resetPassword.button")) { submit(token, password) }
}

@Composable
fun MoleculeSettingsPanel(
  name: String,
  save: (String) -> Unit,
  change: (String, String) -> Unit,
  logout: () -> Unit,
) {
  val updated = field("settings.name", initial = name)
  MoleculeButton(t("common.saveChanges")) { save(updated) }
  val current = field("settings.changePasswordModal.currentPassword", true)
  val next = field("settings.changePasswordModal.newPassword", true)
  MoleculeButton(t("settings.changePassword")) { change(current, next) }
  MoleculeButton(t("settings.signOutDevice"), logout)
}

@Composable
fun MoleculeAppHeader(title: String) {
  Box(Modifier.fillMaxWidth().height(LocalTokens.current.control), contentAlignment = Alignment.CenterStart) {
    Text(title, style = MaterialTheme.typography.headlineMedium)
  }
}

@Composable
fun MoleculeApp(
  services: Registry,
  router: Router,
  restore: Boolean,
  consumeLink: () -> AccountLink? = { null },
  oauthProviders: Set<String> = emptySet(),
  authorize: ((String) -> Unit)? = null,
  allowTwoFactorSettings: Boolean = false,
  ready: (String) -> Unit = {},
) {
  val auth = services.getProvider(Services.auth)
  val store = services.getProvider(Services.storage)
  val route by router.route.collectAsState()
  val user by auth.user.collectAsState()
  val scope = rememberCoroutineScope()
  val status = remember { services.getProvider(Services.state).createStore("") }
  var resetToken by remember { mutableStateOf("") }
  var initialized by remember { mutableStateOf(false) }
  var busy by remember { mutableStateOf(false) }
  var challenge by remember(route) { mutableStateOf(false) }
  var language by remember { mutableStateOf(store.get("locale") ?: "en") }
  val available by produceState<List<Language>>(emptyList()) { value = languages() }
  var dark by remember { mutableStateOf(store.get("dark") == "true") }

  fun open(path: String) {
    if (path != "/reset-password") resetToken = ""
    router.open(path, auth.user.value != null)
  }

  fun runAction(
    success: String = "",
    action: suspend () -> Unit,
  ) {
    if (busy) return
    busy = true
    status.value = ""
    scope.launch {
      try {
        action()
        status.value = success
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        status.value = "auth.error.requestFailed"
      } finally {
        busy = false
        open(route)
      }
    }
  }
  LaunchedEffect(auth) {
    val link = consumeLink()
    if (link != null || restore) {
      try {
        when (link) {
          is AccountLink.Reset -> resetToken = link.token
          is AccountLink.OAuth -> auth.oauth(link.provider, link.code, link.state)
          AccountLink.Invalid -> status.value = "auth.error.requestFailed"
          null -> auth.restore()
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        status.value = "auth.error.requestFailed"
      }
    }
    open(route)
    initialized = true
  }
  if (!initialized) return
  MoleculeTheme(services.getProvider(Services.theme), dark, language, services.get(fontsKey)) {
    val tokens = LocalTokens.current
    Surface(Modifier.fillMaxSize()) {
      Box(contentAlignment = Alignment.TopCenter) {
        Column(
          Modifier
            .widthIn(
              max = tokens.width,
            ).fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = tokens.gap),
          verticalArrangement = Arrangement.spacedBy(tokens.gap),
        ) {
          key(route) {
            MoleculeAppHeader(
              when (route) {
                "/settings" -> t("settings.title", "Settings")
                "/signup" -> t("auth.signup.createAccount")
                "/forgot-password" -> t("auth.login.forgotPassword")
                "/reset-password" -> t("auth.resetPassword.title")
                else -> t("auth.login.signInTitle")
              },
            )
            when (route) {
              "/settings" ->
                user?.let { account ->
                  MoleculeSettingsPanel(
                    account.name,
                    { runAction("common.saved") { auth.update(it) } },
                    { current, next -> runAction("common.saved") { auth.changePassword(current, next) } },
                    { runAction { auth.logout() } },
                  )
                  if (allowTwoFactorSettings) MoleculeTwoFactorSettings(account, auth)
                  TextButton(onClick = {
                    dark = !dark
                    store.put("dark", dark.toString())
                  }) {
                    Text(t("settings.darkMode", "Dark mode"))
                  }
                  var showDevices by remember(account.id) { mutableStateOf(false) }
                  TextButton({ showDevices = !showDevices }) {
                    Text(t("settings.devices", "Devices"))
                  }
                  if (showDevices) {
                    val devices = remember(auth, account.id) { auth.devices() }
                    services.get(deviceKey)?.let { MoleculeThisDevice(it.device, it.online) }
                    MoleculeDevicesSection(devices)
                  }
                }
              "/signup" ->
                MoleculeSignupForm { username, email, password ->
                  runAction { auth.signup(username, email, password) }
                }
              "/forgot-password" -> MoleculeForgotPassword { runAction("auth.forgotPassword.success") { auth.forgot(it) } }
              "/reset-password" ->
                MoleculeResetPassword(resetToken) { token, password ->
                  runAction("common.saved") {
                    auth.reset(token, password)
                    open("/login")
                  }
                }
              else ->
                MoleculeLoginForm(challenge) { email, password, code ->
                  runAction { challenge = !auth.login(email, password, code) }
                }
            }
            if (route == "/login") {
              if (authorize != null && !challenge) {
                MoleculeOAuthButtons(
                  providers = oauthProviders.toList(),
                  onSelect = { provider -> authorize(auth.oauthPath(provider, "/oauth/$provider")) },
                  layout = OAuthLayout.Vertical,
                  showLabels = true,
                )
              }
              TextButton(onClick = { open("/signup") }) { Text(t("auth.login.signUp")) }
              TextButton(onClick = { open("/forgot-password") }) { Text(t("auth.login.forgotPassword")) }
            } else if (route != "/settings") {
              TextButton(onClick = { open("/login") }) { Text(t("auth.login.logIn")) }
            }
            if (route == "/login" || route == "/settings") {
              val selected = LocalStrings.current.language
              val current = available.find { it.code == selected }?.name ?: selected
              MoleculeSelect(t("footer.language", "Language") + " · " + current, available.map { it.name }) { index ->
                language = available[index].code
                store.put("locale", language)
              }
            }
            val message = status.observe()
            if (busy) {
              LinearProgressIndicator()
            } else if (message.isNotBlank()) {
              Text(t(message))
            }
            LaunchedEffect(route) {
              withFrameNanos {}
              ready(route)
            }
          }
        }
      }
    }
  }
}
