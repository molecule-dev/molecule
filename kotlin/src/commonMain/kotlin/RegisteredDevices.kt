package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

data class RegisteredDevice(
  val id: String,
  val name: String,
  val platform: String,
  val lastSeen: String?,
  val isCurrent: Boolean,
)

interface RegisteredDevices {
  suspend fun list(): List<RegisteredDevice>

  suspend fun revoke(device: RegisteredDevice)
}

class HttpDevices(
  private val http: Transport,
  private val token: () -> String? = { null },
) : RegisteredDevices {
  override suspend fun list(): List<RegisteredDevice> {
    val rows = http.send("GET", "devices", null, token()).payload as? JsonArray ?: return emptyList()
    return rows.map { entry ->
      val row = entry.jsonObject

      fun text(key: String) = row[key]?.jsonPrimitive?.contentOrNull
      RegisteredDevice(
        requireNotNull(text("id")),
        text("name").orEmpty(),
        text("platform").orEmpty(),
        text("lastSeen"),
        row["isCurrent"]?.jsonPrimitive?.booleanOrNull == true,
      )
    }
  }

  override suspend fun revoke(device: RegisteredDevice) {
    require(!device.isCurrent && Regex("[A-Za-z0-9_-]+").matches(device.id))
    http.send("DELETE", "devices/" + device.id, null, token())
  }
}

@Composable
fun MoleculeThisDevice(
  device: DeviceInfo,
  online: Boolean,
) {
  val unknown = t("settings.unknown", "Unknown")
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    Text(t("settings.thisDevice", "This Device"), Modifier.semantics { heading() })
    Text(t("settings.platform", "Platform"))
    Text(device.os.name.ifBlank { unknown })
    Text(t("settings.browser", "Browser"))
    Text(listOf(device.browser.name, device.browser.version).filter { it.isNotBlank() }.joinToString(" ").ifBlank { unknown })
    Text(t("settings.network", "Network"))
    Text(if (online) t("settings.online", "Online") else t("settings.offline", "Offline"))
  }
}

@Composable
fun MoleculeDevicesSection(
  api: RegisteredDevices,
  renderAction: (@Composable (RegisteredDevice) -> Unit)? = null,
) {
  val scope = rememberCoroutineScope()
  var rows by remember(api) { mutableStateOf<List<RegisteredDevice>?>(null) }
  var confirming by remember(api) { mutableStateOf<String?>(null) }
  var busy by remember(api) { mutableStateOf(false) }
  var failed by remember(api) { mutableStateOf(false) }
  LaunchedEffect(api) {
    rows =
      try {
        api.list()
      } catch (error: CancellationException) {
        throw error
      } catch (_: Exception) {
        emptyList()
      }
  }
  val list = rows
  val gap = LocalTokens.current.gap
  val revoke = t("settings.signOutDevice", "Sign out")
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    Text(t("settings.devices", "Devices"), Modifier.semantics { heading() })
    if (list == null) {
      Text(t("common.loading", "Loading…"))
    } else if (list.isEmpty()) {
      Text(t("settings.noDevices", "No devices found"))
    }
    list?.forEach { device ->
      val target = device.name.ifBlank { device.platform }
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(target, Modifier.weight(1f))
        when {
          renderAction != null -> renderAction(device)
          device.isCurrent -> Text(t("settings.thisDevice", "This Device"))
          confirming != device.id ->
            TextButton({
              confirming = device.id
              failed = false
            }, enabled = !busy) { Text(revoke) }
          else -> {
            TextButton({
              confirming = null
              failed = false
            }, enabled = !busy) { Text(t("common.cancel", "Cancel")) }
            Button({
              busy = true
              failed = false
              scope.launch {
                try {
                  api.revoke(device)
                  rows = list.filterNot { it.id == device.id }
                  confirming = null
                  rows = api.list()
                } catch (error: CancellationException) {
                  throw error
                } catch (_: Exception) {
                  failed = true
                } finally {
                  busy = false
                }
              }
            }, enabled = !busy) { Text(revoke) }
          }
        }
      }
      if (confirming == device.id) Text(t("settings.confirmRevokeDevice", "This device's access will be revoked shortly. Sign it out?"))
    }
    if (failed) Text(t("settings.deviceError", "Could not update devices. Please try again."), color = MaterialTheme.colorScheme.error)
  }
}
