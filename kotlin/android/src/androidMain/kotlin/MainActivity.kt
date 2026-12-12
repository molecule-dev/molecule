package dev.molecule

import android.content.SharedPreferences
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.ui.Modifier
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

class MainActivity : ComponentActivity() {
  private val client = HttpClient { followRedirects = false }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val store = AndroidStorage(getSharedPreferences("molecule", MODE_PRIVATE))
    val services = registry(store, KtorTransport(client, BuildConfig.API_BASE), false)
    val router = Router("/login") {}
    setContent {
      Box(Modifier.safeDrawingPadding()) { MoleculeApp(services, router, false) }
    }
  }

  override fun onDestroy() {
    client.close()
    super.onDestroy()
  }
}
