package dev.molecule

import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.window.ComposeViewport
import io.ktor.client.HttpClient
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

@OptIn(ExperimentalComposeUiApi::class)
fun main() {
  val client = HttpClient { followRedirects = false }
  val services = registry(WebStorage, KtorTransport(client, window.location.origin + "/api"), true)
  val auth = services.getProvider(Services.auth)

  fun path() = window.location.hash.removePrefix("#")
  val router = Router(path()) { if (path() != it) window.location.hash = it }
  window.addEventListener("hashchange", { router.open(path(), auth.user.value != null) })
  val restore = document.cookie.split(';').any { it.trim() == "mol_auth=1" }
  ComposeViewport(document.body!!) {
    MoleculeApp(services, router, restore) { document.title = "Molecule $it" }
  }
}
