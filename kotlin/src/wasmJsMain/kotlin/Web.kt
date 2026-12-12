package dev.molecule

import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.window.ComposeViewport
import kotlinx.browser.document
import kotlinx.browser.window

private object WebStorage : Storage {
  override fun get(key: String) = window.localStorage.getItem(key)

  override fun put(
    key: String,
    value: String,
  ) = window.localStorage.setItem(key, value)

  override fun remove(key: String) = window.localStorage.removeItem(key)
}

@OptIn(ExperimentalComposeUiApi::class, kotlin.js.ExperimentalWasmJsInterop::class)
fun main() {
  val client = moleculeHttpClient()
  val services = appRegistry(WebStorage, client, window.location.origin + "/api", true)
  services.bond(platformKey, PlatformInfo(Platform.Web, userAgent = window.navigator.userAgent))
  services.bond(Device.audio, WebAudio)
  services.bond(Device.clipboard, WebClipboard)
  services.bond(filePickerKey, WebPicker)
  val auth = services.getProvider(Services.auth)

  val providers =
    document
      .querySelector("meta[name='molecule-oauth-providers']")
      ?.getAttribute("content")
      .orEmpty()
      .split(',')
      .map { it.trim() }
      .filter { it.matches(Regex("[a-zA-Z0-9_-]+")) }
      .toSet()
  var incoming = accountLink(window.location.pathname, window.location.search, providers)
  if (incoming != null) {
    val destination = if (incoming is AccountLink.Reset) "/reset-password" else "/login"
    window.history.replaceState(null, "", "/#$destination")
  }

  fun path() = window.location.hash.removePrefix("#")
  val router = Router(path()) { if (path() != it) window.location.hash = it }
  window.addEventListener("hashchange", { router.open(path(), auth.user.value != null) })
  val restore = document.cookie.split(';').any { it.trim() == "mol_auth=1" }
  ComposeViewport(document.body!!) {
    MoleculeApp(
      services,
      router,
      restore,
      consumeLink = { incoming.also { incoming = null } },
      oauthProviders = providers,
      authorize = { window.location.assign(it) },
    ) { document.title = "Molecule $it" }
  }
}
