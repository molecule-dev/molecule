package dev.molecule

import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PushTest {
  private class FakeWebSubscription(
    override val jsonPayload: String,
  ) : WebPushSubscriptionHandle {
    var unsubscribed = false

    override suspend fun unsubscribe(): Boolean {
      unsubscribed = true
      return true
    }
  }

  private class FakeWebServiceWorkerRegistration : WebServiceWorkerRegistration {
    var lastSubscribeOptions: WebPushSubscribeOptions? = null
    var existingSubscription: FakeWebSubscription? = null
    var nextSubscription = FakeWebSubscription("""{"endpoint":"https://push.example/sub1"}""")
    val shownNotifications = mutableListOf<Pair<String, WebNotificationRecord>>()
    val delivered = mutableListOf<WebNotificationRecord>()

    override suspend fun subscribe(options: WebPushSubscribeOptions): WebPushSubscriptionHandle {
      lastSubscribeOptions = options
      existingSubscription = nextSubscription
      return nextSubscription
    }

    override suspend fun getSubscription(): WebPushSubscriptionHandle? = existingSubscription?.takeIf { !it.unsubscribed }

    override suspend fun showNotification(
      title: String,
      record: WebNotificationRecord,
    ) {
      shownNotifications.add(title to record)
    }

    override suspend fun getNotifications(): List<WebNotificationRecord> = delivered.toList()
  }

  private class FakeWebPushDriver(
    override var notificationSupported: Boolean = true,
    override var pushSupported: Boolean = true,
    override var notificationPermission: PushPermissionStatus = PushPermissionStatus.Default,
    override var supportsBadge: Boolean = true,
  ) : WebPushDriver {
    var requestedPermissionResult: PushPermissionStatus = PushPermissionStatus.Granted
    var registration: FakeWebServiceWorkerRegistration? = FakeWebServiceWorkerRegistration()
    var readyCalls = 0
    val windowNotifications = mutableListOf<Pair<String, WebNotificationRecord>>()
    var lastBadge: Int? = null
    var clearedBadge = 0

    override suspend fun requestNotificationPermission(): PushPermissionStatus {
      notificationPermission = requestedPermissionResult
      return requestedPermissionResult
    }

    override suspend fun getRegistration(): WebServiceWorkerRegistration? = registration

    override suspend fun readyRegistration(): WebServiceWorkerRegistration {
      readyCalls++
      return requireNotNull(registration)
    }

    override fun showWindowNotification(
      title: String,
      record: WebNotificationRecord,
    ) {
      windowNotifications.add(title to record)
    }

    override suspend fun setAppBadge(count: Int) {
      lastBadge = count
    }

    override suspend fun clearAppBadge() {
      clearedBadge++
    }
  }

  @Test
  fun urlBase64ToBytesDecodesPaddedUnpaddedAndUrlSafeStrings() {
    assertContentEquals(ByteArray(0), urlBase64ToBytes(""))
    assertContentEquals(byteArrayOf(1, 2, 3), urlBase64ToBytes("AQID"))
    assertContentEquals("Hello".encodeToByteArray(), urlBase64ToBytes("SGVsbG8"))
    assertContentEquals(byteArrayOf(0xFF.toByte(), 0xEF.toByte()), urlBase64ToBytes("_-8"))
    assertFailsWith<IllegalArgumentException> { urlBase64ToBytes("!!!invalid!!!") }
  }

  @Test
  fun webPushProviderFailFastRegistrationVapidPrecedenceAndLifecycle() =
    runTest {
      val unsupported = FakeWebPushDriver(notificationSupported = false, pushSupported = false)
      val unsupportedProvider = WebPushProvider(unsupported)
      assertEquals(PushPermissionStatus.Denied, unsupportedProvider.checkPermission())
      assertEquals(PushPermissionStatus.Denied, unsupportedProvider.requestPermission())
      assertFailsWith<IllegalStateException> { unsupportedProvider.register() }
      assertNull(unsupportedProvider.getToken())

      // Missing SW fails fast WITHOUT ever awaiting readyRegistration().
      val noSwDriver = FakeWebPushDriver().apply { registration = null }
      val noSwProvider = WebPushProvider(noSwDriver)
      val noSwErr = assertFailsWith<IllegalStateException> { noSwProvider.register() }
      assertTrue(noSwErr.message.orEmpty().contains("No service worker"))
      assertEquals(0, noSwDriver.readyCalls)
      noSwProvider.unregister() // Safe no-op when no SW

      // Runtime VAPID key takes precedence over constructor key.
      val driver = FakeWebPushDriver()
      val sw = requireNotNull(driver.registration)
      val provider = WebPushProvider(driver, vapidPublicKey = "AQID", clock = { 1234L })
      val tokens = mutableListOf<PushToken>()
      val unsubToken = provider.onTokenChange { tokens.add(it) }

      val token = provider.register(PushRegisterOptions(vapidPublicKey = "SGVsbG8"))
      assertEquals(PushPlatform.Web, token.platform)
      assertEquals(1234L, token.timestamp)
      assertContentEquals("Hello".encodeToByteArray(), sw.lastSubscribeOptions?.applicationServerKey)
      assertEquals(listOf(token), tokens)
      assertEquals(token, provider.getToken())

      unsubToken()
      provider.unregister()
      assertTrue(sw.nextSubscription.unsubscribed)
      assertNull(provider.getToken())

      // getToken() hydrates from an existing SW subscription when cache is empty.
      val hydrated = WebPushProvider(driver, clock = { 5678L })
      sw.existingSubscription = FakeWebSubscription("""{"endpoint":"https://push.example/existing"}""")
      val existing = hydrated.getToken()
      assertNotNull(existing)
      assertTrue(existing.value.contains("existing"))
    }

  @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
  @Test
  fun webPushProviderLocalDeliveredBadgeAndDestroy() =
    runTest {
      val driver = FakeWebPushDriver(notificationPermission = PushPermissionStatus.Denied)
      val provider = WebPushProvider(driver, scope = backgroundScope, clock = { 1000L })
      assertFailsWith<IllegalStateException> {
        provider.scheduleLocal(LocalNotificationOptions(title = "Blocked"))
      }

      driver.notificationPermission = PushPermissionStatus.Granted
      val immediateId = provider.scheduleLocal(LocalNotificationOptions(id = "n1", title = "Window alert", body = "Hi"))
      assertEquals("n1", immediateId)
      assertEquals(1, driver.windowNotifications.size)

      // Schedule with future timestamp using service worker after register().
      provider.register()
      val delayedId =
        provider.scheduleLocal(
          LocalNotificationOptions(
            id = "n2",
            title = "Future",
            atEpochMs = 1500L,
            badge = 3,
            extra = mapOf("k" to "v"),
          ),
        )
      assertEquals("n2", delayedId)
      val sw = requireNotNull(driver.registration)
      assertEquals(0, sw.shownNotifications.size)
      advanceTimeBy(501L)
      runCurrent()
      assertEquals(1, sw.shownNotifications.size)
      assertEquals("3", sw.shownNotifications[0].second.badge)

      var closed1 = false
      var closed2 = false
      sw.delivered.add(WebNotificationRecord(title = "First", tag = "t1", onClose = { closed1 = true }))
      sw.delivered.add(WebNotificationRecord(title = "Second", tag = "t2", onClose = { closed2 = true }))
      assertEquals(2, provider.getDelivered().size)
      provider.removeDelivered(listOf("t1"))
      assertTrue(closed1)
      assertFalse(closed2)
      provider.removeAllDelivered()
      assertTrue(closed2)

      provider.setBadge(7)
      assertEquals(7, driver.lastBadge)
      assertEquals(0, provider.getBadge())
      provider.clearBadge()
      assertEquals(1, driver.clearedBadge)
      assertEquals(emptyList(), provider.getPendingLocal())

      var receivedCount = 0
      var actionCount = 0
      provider.onNotificationReceived { receivedCount++ }
      provider.onNotificationAction { actionCount++ }
      val sample = PushNotification(id = "p1", title = "Ping")
      provider.emitNotificationReceived(NotificationReceivedEvent(sample, foreground = true))
      provider.emitNotificationAction(NotificationActionEvent(sample, actionId = "open"))
      assertEquals(1, receivedCount)
      assertEquals(1, actionCount)

      provider.destroy()
      provider.emitNotificationReceived(NotificationReceivedEvent(sample, foreground = true))
      assertEquals(1, receivedCount)
    }

  @Test
  fun pushDeviceToggleHelpersFindDeviceSubscriptionAndPlatform() {
    assertNull(findCurrentPushDevice(null))
    assertNull(findCurrentPushDevice(emptyList()))
    val d1 = PushToggleDevice(id = "d1", isCurrent = false)
    val d2 = PushToggleDevice(id = "d2", isCurrent = true, hasPushSubscription = true)
    assertEquals(d2, findCurrentPushDevice(listOf(d1, d2)))
    assertEquals(d1, findCurrentPushDevice(listOf(d1)))

    val androidToken = PushToken("fcm-abc", PushPlatform.Android, 1L)
    val iosToken = PushToken("apns-xyz", PushPlatform.Ios, 1L)
    val webToken = PushToken("""{"endpoint":"https://push.example/1"}""", PushPlatform.Web, 1L)

    assertEquals("fcm", pushPlatformFromToken(androidToken))
    assertEquals("apn", pushPlatformFromToken(iosToken))
    assertEquals("web", pushPlatformFromToken(webToken))

    val androidSub = subscriptionFromPushToken(androidToken).jsonObject
    assertEquals("fcm-abc", androidSub["registrationId"]?.jsonPrimitive?.contentOrNull)
    assertEquals("FCM", androidSub["registrationType"]?.jsonPrimitive?.contentOrNull)

    val iosSub = subscriptionFromPushToken(iosToken).jsonObject
    assertEquals("apns-xyz", iosSub["registrationId"]?.jsonPrimitive?.contentOrNull)
    assertNull(iosSub["registrationType"])

    val webSub = subscriptionFromPushToken(webToken).jsonObject
    assertEquals("https://push.example/1", webSub["endpoint"]?.jsonPrimitive?.contentOrNull)
  }

  @Test
  fun enableDisableAndReadCurrentDevicePushChain() =
    runTest {
      val patched = mutableListOf<Pair<String, JsonObject>>()
      var publicKeyResponse: JsonElement? = Json.parseToJsonElement("""{"publicKey":"VAPID_PUB_1"}""")
      var devicesResponse: JsonElement =
        Json.parseToJsonElement("""[{"id":"dev-1","isCurrent":true,"hasPushSubscription":false}]""")
      var failPatch = false
      var failDevices = false
      val getCalls = mutableListOf<String>()

      val http =
        object : PushToggleHttp {
          override suspend fun get(url: String): JsonElement {
            getCalls.add(url)
            if (url == "/api/devices/push/public-key") {
              return publicKeyResponse ?: error("404 Not Found")
            }
            if (failDevices) error("500 devices")
            return devicesResponse
          }

          override suspend fun patch(
            url: String,
            body: JsonObject,
          ): JsonElement {
            if (failPatch) error("500 patch")
            patched.add(url to body)
            return JsonObject(emptyMap())
          }
        }

      // 1. Permission denied
      val denied =
        enablePushOnCurrentDevice(
          http = http,
          requestPermission = { PushPermissionStatus.Denied },
          register = { error("should not register") },
        )
      assertEquals(PushToggleResult.Failure(PushToggleFailureReason.PermissionDenied), denied)

      // 2. Server unconfigured (404)
      publicKeyResponse = null
      val unconfigured =
        enablePushOnCurrentDevice(
          http = http,
          requestPermission = { PushPermissionStatus.Granted },
          register = { error("should not register") },
        )
      assertEquals(PushToggleResult.Failure(PushToggleFailureReason.ServerUnconfigured), unconfigured)

      // 3. Register failed
      publicKeyResponse = Json.parseToJsonElement("""{"publicKey":"VAPID_PUB_1"}""")
      val regFail =
        enablePushOnCurrentDevice(
          http = http,
          requestPermission = { PushPermissionStatus.Granted },
          register = { throw IllegalStateException("No SW") },
        )
      assertEquals(PushToggleResult.Failure(PushToggleFailureReason.RegisterFailed, "No SW"), regFail)

      // 4. Web success: passes runtime VAPID key and omits pushPlatform
      var seenVapid: String? = null
      val webOk =
        enablePushOnCurrentDevice(
          http = http,
          requestPermission = { PushPermissionStatus.Granted },
          register = { opts ->
            seenVapid = opts?.vapidPublicKey
            PushToken("""{"endpoint":"https://web.push/1"}""", PushPlatform.Web, 10L)
          },
        )
      assertEquals(PushToggleResult.Ok, webOk)
      assertEquals("VAPID_PUB_1", seenVapid)
      assertEquals("/api/devices/dev-1", patched.last().first)
      assertEquals(
        true,
        patched
          .last()
          .second["hasPushSubscription"]
          ?.jsonPrimitive
          ?.booleanOrNull,
      )
      assertNull(patched.last().second["pushPlatform"])

      // 5. Native Android success: skips VAPID key GET and sends pushPlatform = "fcm"
      getCalls.clear()
      val androidOk =
        enablePushOnCurrentDevice(
          http = http,
          requestPermission = { PushPermissionStatus.Granted },
          register = { opts ->
            assertNull(opts)
            PushToken("fcm-token-99", PushPlatform.Android, 20L)
          },
          platform = PushPlatform.Android,
        )
      assertEquals(PushToggleResult.Ok, androidOk)
      assertFalse("/api/devices/push/public-key" in getCalls)
      assertEquals(
        "fcm",
        patched
          .last()
          .second["pushPlatform"]
          ?.jsonPrimitive
          ?.contentOrNull,
      )

      // 6. Disable tolerates unregister error and clears server row
      val disableOk =
        disablePushOnCurrentDevice(
          http = http,
          unregister = { throw IllegalStateException("no sw in dev") },
        )
      assertEquals(PushToggleResult.Ok, disableOk)
      assertEquals(JsonNull, patched.last().second["pushSubscription"])
      assertEquals(
        false,
        patched
          .last()
          .second["hasPushSubscription"]
          ?.jsonPrimitive
          ?.booleanOrNull,
      )

      // 7. Read current device enabled + error fallback
      assertFalse(readCurrentDevicePushEnabled(http))
      devicesResponse = Json.parseToJsonElement("""[{"id":"dev-1","isCurrent":true,"hasPushSubscription":true}]""")
      assertTrue(readCurrentDevicePushEnabled(http))
      failDevices = true
      assertFalse(readCurrentDevicePushEnabled(http))

      // 8. Persist failure surfaced on disable
      failDevices = false
      failPatch = true
      val disableFail = disablePushOnCurrentDevice(http = http, unregister = {})
      assertEquals(PushToggleResult.Failure(PushToggleFailureReason.PersistFailed, "500 patch"), disableFail)
    }
}
