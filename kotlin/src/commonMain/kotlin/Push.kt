@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.time.Clock

enum class PushPermissionStatus(
  val wire: String,
) {
  Granted("granted"),
  Denied("denied"),
  Default("default"),
  Prompt("prompt"),
}

enum class PushPlatform(
  val wire: String,
) {
  Web("web"),
  Ios("ios"),
  Android("android"),
}

enum class LocalNotificationRepeat(
  val wire: String,
) {
  Minute("minute"),
  Hour("hour"),
  Day("day"),
  Week("week"),
  Month("month"),
  Year("year"),
}

data class PushNotificationAction(
  val id: String,
  val title: String,
  val icon: String? = null,
)

data class PushNotification(
  val id: String,
  val title: String,
  val body: String? = null,
  val data: Map<String, Any?>? = null,
  val badge: Int? = null,
  val sound: String? = null,
  val icon: String? = null,
  val image: String? = null,
  val clickAction: String? = null,
  val tag: String? = null,
  val requireInteraction: Boolean? = null,
  val timestamp: Long? = null,
  val actions: List<PushNotificationAction>? = null,
)

data class PushToken(
  val value: String,
  val platform: PushPlatform,
  val timestamp: Long,
)

data class NotificationReceivedEvent(
  val notification: PushNotification,
  val foreground: Boolean,
)

data class NotificationActionEvent(
  val notification: PushNotification,
  val actionId: String? = null,
)

data class LocalNotificationOptions(
  val id: String? = null,
  val title: String,
  val body: String? = null,
  val atEpochMs: Long? = null,
  val repeat: LocalNotificationRepeat? = null,
  val extra: Map<String, Any?>? = null,
  val sound: String? = null,
  val badge: Int? = null,
  val channelId: String? = null,
  val actions: List<PushNotificationAction>? = null,
)

data class PushRegisterOptions(
  val vapidPublicKey: String? = null,
)

interface PushProvider {
  suspend fun checkPermission(): PushPermissionStatus

  suspend fun requestPermission(): PushPermissionStatus

  suspend fun register(options: PushRegisterOptions? = null): PushToken

  suspend fun unregister()

  suspend fun getToken(): PushToken?

  fun onNotificationReceived(listener: (NotificationReceivedEvent) -> Unit): () -> Unit

  fun onNotificationAction(listener: (NotificationActionEvent) -> Unit): () -> Unit

  fun onTokenChange(listener: (PushToken) -> Unit): () -> Unit

  suspend fun scheduleLocal(options: LocalNotificationOptions): String

  suspend fun cancelLocal(id: String)

  suspend fun cancelAllLocal()

  suspend fun getPendingLocal(): List<LocalNotificationOptions>

  suspend fun getDelivered(): List<PushNotification>

  suspend fun removeDelivered(ids: List<String>)

  suspend fun removeAllDelivered()

  suspend fun setBadge(count: Int)

  suspend fun getBadge(): Int

  suspend fun clearBadge()

  fun destroy()
}

val pushKey = Key<PushProvider>("push")

private const val BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

fun urlBase64ToBytes(base64Url: String): ByteArray {
  if (base64Url.isEmpty()) return ByteArray(0)
  val padCount = (4 - (base64Url.length % 4)) % 4
  val normalized =
    buildString(base64Url.length + padCount) {
      for (ch in base64Url) {
        append(
          when (ch) {
            '-' -> '+'
            '_' -> '/'
            else -> ch
          },
        )
      }
      repeat(padCount) { append('=') }
    }

  val output = mutableListOf<Byte>()
  var index = 0
  while (index < normalized.length) {
    val c0 = normalized[index]
    val c1 = normalized[index + 1]
    val c2 = normalized[index + 2]
    val c3 = normalized[index + 3]
    val v0 = BASE64_ALPHABET.indexOf(c0)
    val v1 = BASE64_ALPHABET.indexOf(c1)
    require(v0 >= 0 && v1 >= 0) { "Invalid base64url character" }
    output.add(((v0 shl 2) or (v1 ushr 4)).toByte())
    if (c2 != '=') {
      val v2 = BASE64_ALPHABET.indexOf(c2)
      require(v2 >= 0) { "Invalid base64url character" }
      output.add((((v1 and 0x0F) shl 4) or (v2 ushr 2)).toByte())
      if (c3 != '=') {
        val v3 = BASE64_ALPHABET.indexOf(c3)
        require(v3 >= 0) { "Invalid base64url character" }
        output.add((((v2 and 0x03) shl 6) or v3).toByte())
      }
    }
    index += 4
  }
  return output.toByteArray()
}

data class WebPushSubscribeOptions(
  val userVisibleOnly: Boolean = true,
  val applicationServerKey: ByteArray? = null,
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is WebPushSubscribeOptions) return false
    if (userVisibleOnly != other.userVisibleOnly) return false
    if (applicationServerKey == null && other.applicationServerKey == null) return true
    if (applicationServerKey == null || other.applicationServerKey == null) return false
    return applicationServerKey.contentEquals(other.applicationServerKey)
  }

  override fun hashCode(): Int {
    var result = userVisibleOnly.hashCode()
    result = 31 * result + (applicationServerKey?.contentHashCode() ?: 0)
    return result
  }
}

interface WebPushSubscriptionHandle {
  val jsonPayload: String

  suspend fun unsubscribe(): Boolean
}

data class WebNotificationRecord(
  val title: String,
  val body: String? = null,
  val data: Map<String, Any?>? = null,
  val tag: String? = null,
  val icon: String? = null,
  val image: String? = null,
  val badge: String? = null,
  val timestamp: Long? = null,
  val actions: List<PushNotificationAction>? = null,
  val onClose: () -> Unit = {},
)

interface WebServiceWorkerRegistration {
  suspend fun subscribe(options: WebPushSubscribeOptions): WebPushSubscriptionHandle

  suspend fun getSubscription(): WebPushSubscriptionHandle?

  suspend fun showNotification(
    title: String,
    record: WebNotificationRecord,
  )

  suspend fun getNotifications(): List<WebNotificationRecord>
}

interface WebPushDriver {
  val notificationSupported: Boolean
  val pushSupported: Boolean
  val notificationPermission: PushPermissionStatus
  val supportsBadge: Boolean

  suspend fun requestNotificationPermission(): PushPermissionStatus

  suspend fun getRegistration(): WebServiceWorkerRegistration?

  suspend fun readyRegistration(): WebServiceWorkerRegistration

  fun showWindowNotification(
    title: String,
    record: WebNotificationRecord,
  )

  suspend fun setAppBadge(count: Int)

  suspend fun clearAppBadge()
}

class WebPushProvider(
  private val driver: WebPushDriver,
  private val vapidPublicKey: String? = null,
  private val scope: CoroutineScope? = null,
  private val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) : PushProvider {
  private val notificationReceivedListeners = mutableSetOf<(NotificationReceivedEvent) -> Unit>()
  private val notificationActionListeners = mutableSetOf<(NotificationActionEvent) -> Unit>()
  private val tokenChangeListeners = mutableSetOf<(PushToken) -> Unit>()
  private var currentToken: PushToken? = null
  private var registration: WebServiceWorkerRegistration? = null
  private var idCounter = 0L

  private suspend fun getReadyRegistration(): WebServiceWorkerRegistration? {
    val existing = driver.getRegistration() ?: return null
    return driver.readyRegistration().also {
      if (it !== existing) {
        registration = it
      }
    }
  }

  private fun nextGeneratedId(): String {
    idCounter += 1L
    return "web-notif-$idCounter"
  }

  override suspend fun checkPermission(): PushPermissionStatus {
    if (!driver.notificationSupported) return PushPermissionStatus.Denied
    return driver.notificationPermission
  }

  override suspend fun requestPermission(): PushPermissionStatus {
    if (!driver.notificationSupported) return PushPermissionStatus.Denied
    return driver.requestNotificationPermission()
  }

  override suspend fun register(options: PushRegisterOptions?): PushToken {
    if (!driver.pushSupported) {
      throw IllegalStateException("Push notifications not supported")
    }
    val readyReg =
      getReadyRegistration()
        ?: throw IllegalStateException(
          "No service worker is registered. Push notifications need the production app build with @molecule/app-pwa-default installed.",
        )
    registration = readyReg

    val applicationServerKey = options?.vapidPublicKey ?: vapidPublicKey
    val subscribeOptions =
      WebPushSubscribeOptions(
        userVisibleOnly = true,
        applicationServerKey = applicationServerKey?.takeIf { it.isNotEmpty() }?.let { key -> urlBase64ToBytes(key) },
      )
    val subscription = readyReg.subscribe(subscribeOptions)
    val token =
      PushToken(
        value = subscription.jsonPayload,
        platform = PushPlatform.Web,
        timestamp = clock(),
      )
    currentToken = token
    tokenChangeListeners.toList().forEach { listener -> listener(token) }
    return token
  }

  override suspend fun unregister() {
    if (registration == null) {
      registration = getReadyRegistration()
    }
    val reg = registration
    if (reg == null) {
      currentToken = null
      return
    }
    val subscription = reg.getSubscription()
    if (subscription != null) {
      subscription.unsubscribe()
    }
    currentToken = null
  }

  override suspend fun getToken(): PushToken? {
    currentToken?.let { return it }
    if (!driver.pushSupported) return null
    val reg = getReadyRegistration() ?: return null
    registration = reg
    val subscription = reg.getSubscription() ?: return null
    val token =
      PushToken(
        value = subscription.jsonPayload,
        platform = PushPlatform.Web,
        timestamp = clock(),
      )
    currentToken = token
    return token
  }

  override fun onNotificationReceived(listener: (NotificationReceivedEvent) -> Unit): () -> Unit {
    notificationReceivedListeners.add(listener)
    return { notificationReceivedListeners.remove(listener) }
  }

  override fun onNotificationAction(listener: (NotificationActionEvent) -> Unit): () -> Unit {
    notificationActionListeners.add(listener)
    return { notificationActionListeners.remove(listener) }
  }

  override fun onTokenChange(listener: (PushToken) -> Unit): () -> Unit {
    tokenChangeListeners.add(listener)
    return { tokenChangeListeners.remove(listener) }
  }

  fun emitNotificationReceived(event: NotificationReceivedEvent) {
    notificationReceivedListeners.toList().forEach { listener -> listener(event) }
  }

  fun emitNotificationAction(event: NotificationActionEvent) {
    notificationActionListeners.toList().forEach { listener -> listener(event) }
  }

  override suspend fun scheduleLocal(options: LocalNotificationOptions): String {
    if (checkPermission() != PushPermissionStatus.Granted) {
      throw IllegalStateException("Notification permission not granted")
    }
    val id = options.id?.takeIf { it.isNotEmpty() } ?: nextGeneratedId()
    val mergedData =
      buildMap<String, Any?> {
        put("id", id)
        options.extra?.let { putAll(it) }
      }
    val record =
      WebNotificationRecord(
        title = options.title,
        body = options.body,
        data = mergedData,
        tag = id,
        badge = options.badge?.takeIf { it != 0 }?.toString(),
        actions = options.actions,
      )

    val showNow: suspend () -> Unit = {
      val reg = registration
      if (reg != null) {
        reg.showNotification(options.title, record)
      } else {
        driver.showWindowNotification(options.title, record)
      }
    }

    val delayMs = options.atEpochMs?.let { it - clock() } ?: 0L
    if (delayMs > 0L && scope != null) {
      scope.launch {
        delay(delayMs)
        showNow()
      }
    } else {
      showNow()
    }
    return id
  }

  override suspend fun cancelLocal(id: String) {
    // Web API does not track individual scheduled local notification timers.
  }

  override suspend fun cancelAllLocal() {
    // Web API does not track scheduled local notification timers.
  }

  override suspend fun getPendingLocal(): List<LocalNotificationOptions> = emptyList()

  override suspend fun getDelivered(): List<PushNotification> {
    if (registration == null) {
      registration = getReadyRegistration()
    }
    val reg = registration ?: return emptyList()
    return reg.getNotifications().map { n ->
      PushNotification(
        id = n.tag?.takeIf { it.isNotEmpty() } ?: nextGeneratedId(),
        title = n.title,
        body = n.body?.takeIf { it.isNotEmpty() },
        data = n.data,
        icon = n.icon?.takeIf { it.isNotEmpty() },
        image = n.image?.takeIf { it.isNotEmpty() },
        tag = n.tag?.takeIf { it.isNotEmpty() },
        timestamp = n.timestamp,
      )
    }
  }

  override suspend fun removeDelivered(ids: List<String>) {
    if (registration == null) {
      registration = getReadyRegistration()
    }
    val reg = registration ?: return
    val idSet = ids.toSet()
    for (n in reg.getNotifications()) {
      if ((n.tag ?: "") in idSet) {
        n.onClose()
      }
    }
  }

  override suspend fun removeAllDelivered() {
    if (registration == null) {
      registration = getReadyRegistration()
    }
    val reg = registration ?: return
    for (n in reg.getNotifications()) {
      n.onClose()
    }
  }

  override suspend fun setBadge(count: Int) {
    if (driver.supportsBadge) {
      driver.setAppBadge(count)
    }
  }

  override suspend fun getBadge(): Int = 0

  override suspend fun clearBadge() {
    if (driver.supportsBadge) {
      driver.clearAppBadge()
    }
  }

  override fun destroy() {
    notificationReceivedListeners.clear()
    notificationActionListeners.clear()
    tokenChangeListeners.clear()
  }
}

interface PushToggleHttp {
  suspend fun get(url: String): JsonElement

  suspend fun patch(
    url: String,
    body: JsonObject,
  ): JsonElement
}

data class PushToggleDevice(
  val id: String,
  val isCurrent: Boolean = false,
  val hasPushSubscription: Boolean = false,
)

enum class PushToggleFailureReason(
  val wire: String,
) {
  PermissionDenied("permission-denied"),
  ServerUnconfigured("server-unconfigured"),
  RegisterFailed("register-failed"),
  PersistFailed("persist-failed"),
}

sealed class PushToggleResult {
  abstract val ok: Boolean

  data object Ok : PushToggleResult() {
    override val ok: Boolean = true
  }

  data class Failure(
    val reason: PushToggleFailureReason,
    val message: String? = null,
  ) : PushToggleResult() {
    override val ok: Boolean = false
  }
}

fun findCurrentPushDevice(devices: List<PushToggleDevice>?): PushToggleDevice? {
  if (devices.isNullOrEmpty()) return null
  return devices.firstOrNull { it.isCurrent } ?: devices.first()
}

fun subscriptionFromPushToken(token: PushToken): JsonElement =
  when (token.platform) {
    PushPlatform.Android ->
      buildJsonObject {
        put("registrationId", token.value)
        put("registrationType", "FCM")
      }
    PushPlatform.Ios ->
      buildJsonObject {
        put("registrationId", token.value)
      }
    PushPlatform.Web -> Json.parseToJsonElement(token.value)
  }

fun pushPlatformFromToken(token: PushToken): String =
  when (token.platform) {
    PushPlatform.Android -> "fcm"
    PushPlatform.Ios -> "apn"
    PushPlatform.Web -> "web"
  }

private fun parsePushToggleDevices(element: JsonElement): List<PushToggleDevice> =
  element.jsonArray.map { entry ->
    val obj = entry.jsonObject
    PushToggleDevice(
      id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      isCurrent = obj["isCurrent"]?.jsonPrimitive?.booleanOrNull == true,
      hasPushSubscription = obj["hasPushSubscription"]?.jsonPrimitive?.booleanOrNull == true,
    )
  }

suspend fun enablePushOnCurrentDevice(
  http: PushToggleHttp,
  requestPermission: suspend () -> PushPermissionStatus,
  register: suspend (PushRegisterOptions?) -> PushToken,
  platform: PushPlatform? = null,
  isNative: Boolean? = null,
): PushToggleResult {
  val permission = requestPermission()
  if (permission != PushPermissionStatus.Granted) {
    return PushToggleResult.Failure(PushToggleFailureReason.PermissionDenied)
  }

  val nativeRuntime = isNative ?: (platform != null && platform != PushPlatform.Web)

  var publicKey: String? = null
  if (!nativeRuntime) {
    publicKey =
      try {
        val response = http.get("/api/devices/push/public-key")
        response.jsonObject["publicKey"]?.jsonPrimitive?.contentOrNull
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        null
      }
    if (publicKey.isNullOrEmpty()) {
      return PushToggleResult.Failure(PushToggleFailureReason.ServerUnconfigured)
    }
  }

  val token =
    try {
      if (nativeRuntime) {
        register(null)
      } else {
        register(PushRegisterOptions(vapidPublicKey = publicKey))
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Exception) {
      return PushToggleResult.Failure(
        reason = PushToggleFailureReason.RegisterFailed,
        message = error.message ?: error.toString(),
      )
    }

  try {
    val devices = parsePushToggleDevices(http.get("/api/devices"))
    val device =
      findCurrentPushDevice(devices)
        ?: return PushToggleResult.Failure(PushToggleFailureReason.PersistFailed)
    val patchBody =
      buildJsonObject {
        put("pushSubscription", subscriptionFromPushToken(token))
        put("hasPushSubscription", true)
        if (token.platform != PushPlatform.Web) {
          put("pushPlatform", pushPlatformFromToken(token))
        }
      }
    http.patch("/api/devices/${device.id}", patchBody)
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (error: Exception) {
    return PushToggleResult.Failure(
      reason = PushToggleFailureReason.PersistFailed,
      message = error.message ?: error.toString(),
    )
  }

  return PushToggleResult.Ok
}

suspend fun disablePushOnCurrentDevice(
  http: PushToggleHttp,
  unregister: suspend () -> Unit,
): PushToggleResult {
  try {
    unregister()
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: Exception) {
    // Best-effort client unsubscribe; server-side clear below stops further pushes.
  }

  try {
    val devices = parsePushToggleDevices(http.get("/api/devices"))
    val device = findCurrentPushDevice(devices)
    if (device != null) {
      val patchBody =
        buildJsonObject {
          put("pushSubscription", JsonNull)
          put("hasPushSubscription", false)
        }
      http.patch("/api/devices/${device.id}", patchBody)
    }
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (error: Exception) {
    return PushToggleResult.Failure(
      reason = PushToggleFailureReason.PersistFailed,
      message = error.message ?: error.toString(),
    )
  }

  return PushToggleResult.Ok
}

suspend fun readCurrentDevicePushEnabled(http: PushToggleHttp): Boolean =
  try {
    val devices = parsePushToggleDevices(http.get("/api/devices"))
    findCurrentPushDevice(devices)?.hasPushSubscription == true
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: Exception) {
    false
  }
