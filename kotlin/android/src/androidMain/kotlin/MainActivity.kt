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
      bond(Device.audio, AndroidAudio)
      bond(NativeServices.battery, AndroidBattery(application))
      bond(NativeServices.network, AndroidNetwork(application))
      bond(NativeServices.haptics, AndroidHaptics(application))
      bond(Device.clipboard, AndroidClipboard(application))
    }
  val router = Router("/login") {}

  override fun onCleared() {
    database.close()
    client.close()
    super.onCleared()
  }
}

class MainActivity : ComponentActivity() {
  private val session by viewModels<SessionModel>()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    session.services.setProvider(filePickerKey, AndroidFilePicker(this))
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
