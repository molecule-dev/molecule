package dev.molecule
import androidx.compose.ui.window.Window
import androidx.compose.ui.window.application
import kotlinx.coroutines.cancel
import java.nio.file.Files
import java.nio.file.Path
import java.util.prefs.Preferences
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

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

internal fun Registry.bindDesktopPersistence(
  directory: Path?,
  secureBacking: Storage = MemoryStorage(),
  key: SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey(),
): SqliteDatabase {
  val path = directory?.let { Files.createDirectories(it).resolve("client.sqlite").toString() } ?: ":memory:"
  val database = SqliteDatabase(path)
  try {
    val blobs = DatabaseBlobs(database)
    val vault = SecureStorage(secureBacking, key)
    bond(Persistence.database, database)
    bond(Persistence.blobs, blobs)
    bond(Persistence.secure, vault)
    return database
  } catch (failure: Throwable) {
    database.close()
    throw failure
  }
}

fun main() {
  val client = moleculeHttpClient()
  val base = System.getenv("MOLECULE_API_URL") ?: "http://localhost:4000/api"
  val services = appRegistry(DesktopStorage, client, base, false)
  val directory =
    if (services.getProvider(Services.storage) === DesktopStorage) {
      Path.of(System.getProperty("user.home"), ".molecule", "desktop")
    } else {
      null
    }
  val database = services.bindDesktopPersistence(directory)
  services.bond(
    platformKey,
    PlatformInfo(desktopPlatform(System.getProperty("os.name")), appVersion = PlatformInfo::class.java.`package`.implementationVersion),
  )
  val filesRoot = Path.of(System.getProperty("user.home"), ".molecule", "desktop", "files")
  val fileRoots = listOf(FileDirectory.Data, FileDirectory.Cache, FileDirectory.Temp, FileDirectory.Documents)
  services.bond(filesystemKey, NioFiles(fileRoots.associateWith { filesRoot.resolve(it.name.lowercase()) }))
  services.bond(filePickerKey, DesktopPicker)
  services.bond(Device.audio, DesktopAudio)
  services.bond(Device.clipboard, DesktopClipboard)
  val hostScope = kotlinx.coroutines.MainScope()
  val lifecycle = AppLifecycle(services, hostScope, launchInfo = LaunchInfo(true))
  lifecycle.onClose { hostScope.cancel() }
  services.bond(lifecycleKey, lifecycle)
  val router = Router("/login") {}
  application {
    Window(onCloseRequest = {
      lifecycle.terminate()
      lifecycle.close()
      database.close()
      client.close()
      exitApplication()
    }, title = "Molecule") {
      androidx.compose.runtime.DisposableEffect(window) {
        val host = window
        val listener =
          object : java.awt.event.WindowAdapter() {
            override fun windowActivated(e: java.awt.event.WindowEvent) = lifecycle.transition(AppState.Active)

            override fun windowDeactivated(e: java.awt.event.WindowEvent) {
              if (lifecycle.state != AppState.Background) lifecycle.transition(AppState.Inactive)
            }

            override fun windowIconified(e: java.awt.event.WindowEvent) = lifecycle.transition(AppState.Background)

            override fun windowDeiconified(e: java.awt.event.WindowEvent) {
              lifecycle.transition(if (host.isActive) AppState.Active else AppState.Inactive)
            }
          }
        lifecycle.transition(if (host.isActive) AppState.Active else AppState.Inactive)
        host.addWindowListener(listener)
        onDispose { host.removeWindowListener(listener) }
      }
      MoleculeApp(services, router, false)
    }
  }
}
