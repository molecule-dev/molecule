package dev.molecule

import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.window.ComposeViewport
import kotlinx.browser.document
import kotlinx.browser.window

@OptIn(kotlin.js.ExperimentalWasmJsInterop::class)
internal object WebStorage : Storage {
  private const val PREFIX = "dev.molecule."
  private val store get() = window.localStorage
  private val legacy = setOf("dark", "locale")

  override fun keys(): List<String> =
    (0 until store.length)
      .mapNotNull { i ->
        val raw = store.key(i) ?: return@mapNotNull null
        when {
          raw.startsWith(PREFIX) -> raw.removePrefix(PREFIX)
          raw in legacy -> raw
          else -> null
        }
      }.distinct()

  override fun get(key: String): String? = store.getItem(PREFIX + key) ?: if (key in legacy) store.getItem(key) else null

  override fun put(
    key: String,
    value: String,
  ) {
    store.setItem(PREFIX + key, value)
    if (key in legacy) store.removeItem(key)
  }

  override fun remove(key: String) {
    store.removeItem(PREFIX + key)
    if (key in legacy) store.removeItem(key)
  }
}

@OptIn(ExperimentalComposeUiApi::class, kotlin.js.ExperimentalWasmJsInterop::class)
fun main() {
  val client = moleculeHttpClient()
  val services = appRegistry(WebStorage, client, window.location.origin + "/api", true)
  services.bond(platformKey, PlatformInfo(Platform.Web, userAgent = window.navigator.userAgent))
  services.bond(Device.audio, WebAudio)
  services.bond(recordingKey, BrowserRecording)
  services.bond(Device.clipboard, WebClipboard)
  services.bond(filePickerKey, WebPicker)
  services.bond(localBlobProviderKey, WebBlobProvider("molecule"))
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

  installBrowserServices(services)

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
      allowTwoFactorSettings = document.querySelector("meta[name='molecule-two-factor']")?.getAttribute("content") == "enabled",
      authorize = { window.location.assign(it) },
    ) { document.title = "Molecule $it" }
  }
}
