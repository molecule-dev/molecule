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
import io.ktor.client.HttpClient

private class AndroidStorage(
  private val prefs: SharedPreferences,
) : Storage {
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
  private val client = HttpClient { followRedirects = false }
  private val store = AndroidStorage(application.getSharedPreferences("molecule", Context.MODE_PRIVATE))
  val services =
    registry(store, KtorTransport(client, BuildConfig.API_BASE), false).apply {
      bond(Device.audio, AndroidAudio)
      bond(Device.clipboard, AndroidClipboard(application))
    }
  val router = Router("/login") {}

  override fun onCleared() {
    client.close()
    super.onCleared()
  }
}

class MainActivity : ComponentActivity() {
  private val session by viewModels<SessionModel>()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setContent {
      Box(Modifier.safeDrawingPadding()) { MoleculeApp(session.services, session.router, false) }
    }
  }
}
