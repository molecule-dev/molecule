package dev.molecule

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.ui.Modifier
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope

private class AndroidStorage(
  private val prefs: SharedPreferences,
) : Storage {
  override fun keys() = prefs.all.keys.toList()

  override fun get(key: String) = prefs.getString(key, null)

  override fun put(
    key: String,
    value: String,
  ) {
    prefs.edit().putString(key, value).apply()
  }

  override fun remove(key: String) {
    prefs.edit().remove(key).apply()
  }
}

class SessionModel(
  application: Application,
) : AndroidViewModel(application) {
  private val client = moleculeHttpClient()
  private val store = AndroidStorage(application.getSharedPreferences("molecule", Context.MODE_PRIVATE))
  private val database = AndroidDatabase(application)
  val persistSession = storage(store) === store
  private val secure = AndroidSecureStorage(AndroidStorage(application.getSharedPreferences("molecule.secure", Context.MODE_PRIVATE)))
  val services =
    appRegistry(store, client, BuildConfig.API_BASE, false, if (persistSession) secure else null).apply {
      bond(Persistence.database, database)
      bond(Persistence.blobs, DatabaseBlobs(database))
      bond(Persistence.secure, secure)
      bond(platformKey, PlatformInfo(Platform.Android, BuildConfig.DEBUG, !BuildConfig.DEBUG, appVersion = BuildConfig.VERSION_NAME))
      val fileRoots =
        buildMap {
          put(FileDirectory.Data, application.filesDir.toPath().resolve("data"))
          put(FileDirectory.Documents, application.filesDir.toPath().resolve("documents"))
          put(FileDirectory.Cache, application.cacheDir.toPath().resolve("cache"))
          put(FileDirectory.Temp, application.cacheDir.toPath().resolve("temp"))
          application.getExternalFilesDir(null)?.let { put(FileDirectory.External, it.toPath().resolve("files")) }
        }
      bond(filesystemKey, NioFiles(fileRoots))
      bond(Device.audio, AndroidAudio)
      bond(shareKey, androidShare(application))
      bond(NativeServices.battery, AndroidBattery(application))
      bond(NativeServices.network, AndroidNetwork(application))
      bond(NativeServices.haptics, AndroidHaptics(application))
      bond(Device.clipboard, AndroidClipboard(application))
    }
  private var lifecycleSignals: AppLifecycle? = null

  fun lifecycleFor(
    url: String?,
    coldStart: Boolean,
  ): AppLifecycle =
    lifecycleSignals ?: AppLifecycle(services, viewModelScope, AppState.Inactive, LaunchInfo(coldStart, url)).also {
      lifecycleSignals = it
      services.bond(lifecycleKey, it)
      it.observeDevices()
    }

  val router = Router("/login") {}

  override fun onCleared() {
    lifecycleSignals?.terminate()
    lifecycleSignals?.close()
    database.close()
    client.close()
    super.onCleared()
  }
}

class MainActivity : ComponentActivity() {
  private val session by viewModels<SessionModel>()

  private lateinit var signals: AppLifecycle

  override fun onResume() {
    super.onResume()
    signals.transition(AppState.Active)
  }

  override fun onPause() {
    signals.transition(AppState.Inactive)
    super.onPause()
  }

  override fun onStop() {
    signals.transition(AppState.Background)
    super.onStop()
  }

  override fun onNewIntent(intent: android.content.Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    intent.dataString?.let { signals.openUrl(it) }
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    if (::signals.isInitialized && level != android.content.ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) signals.warnMemory()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    signals = session.lifecycleFor(intent?.dataString, savedInstanceState == null)
    session.services.setProvider(filePickerKey, AndroidFilePicker(this))
    session.services.setProvider(orientationKey, AndroidOrientation(this))
    session.services.setProvider(geolocationKey, AndroidLocation(this))
    session.services.setProvider(recordingKey, AndroidRecording(this))
    session.services.setProvider(brightnessKey, AndroidBrightness(this))
    setContent {
      Box(Modifier.safeDrawingPadding()) {
        MoleculeApp(
          session.services,
          session.router,
          session.services
            .getProvider(Services.auth)
            .user.value == null && session.persistSession,
        )
      }
    }
  }
}
