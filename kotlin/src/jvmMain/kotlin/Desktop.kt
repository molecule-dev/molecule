package dev.molecule

import androidx.compose.ui.window.Window
import androidx.compose.ui.window.application
import java.util.prefs.Preferences

private object DesktopStorage : Storage {
  private val prefs = Preferences.userRoot().node("dev/molecule")

  override fun keys() = prefs.keys().toList()

  override fun get(key: String): String? = prefs.get(key, null)

  override fun put(
    key: String,
    value: String,
  ) = prefs.put(key, value)

  override fun remove(key: String) = prefs.remove(key)
}

fun main() {
  val client = moleculeHttpClient()
  val base = System.getenv("MOLECULE_API_URL") ?: "http://localhost:4000/api"
  val services = appRegistry(DesktopStorage, client, base, false)
  services.bond(
    platformKey,
    PlatformInfo(desktopPlatform(System.getProperty("os.name")), appVersion = PlatformInfo::class.java.`package`.implementationVersion),
  )
  services.bond(filePickerKey, DesktopPicker)
  services.bond(Device.audio, DesktopAudio)
  services.bond(Device.clipboard, DesktopClipboard)
  val router = Router("/login") {}
  application {
    Window(onCloseRequest = {
      client.close()
      exitApplication()
    }, title = "Molecule") {
      MoleculeApp(services, router, false)
    }
  }
}
