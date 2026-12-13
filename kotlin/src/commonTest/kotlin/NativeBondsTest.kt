package dev.molecule

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NativeBondsTest {
  // 1. @molecule/app-badge-capacitor
  @Test
  fun capacitorBadgeProviderCountFloorZeroClearPermissionsAndWebFallback() =
    runTest {
      val calls = mutableListOf<String>()
      var nativeCount = 0
      var nativePermission = "prompt-with-rationale"
      val plugin =
        object : CapacitorBadgePlugin {
          override suspend fun get(): Int = nativeCount

          override suspend fun set(count: Int) {
            nativeCount = count
            calls.add("set:$count")
          }

          override suspend fun increase() {
            nativeCount += 1
            calls.add("increase")
          }

          override suspend fun decrease() {
            nativeCount -= 1
            calls.add("decrease")
          }

          override suspend fun clear() {
            nativeCount = 0
            calls.add("clear")
          }

          override suspend fun isSupported(): Boolean = true

          override suspend fun checkPermissions(): String = nativePermission

          override suspend fun requestPermissions(): String {
            nativePermission = "granted"
            return nativePermission
          }
        }

      val nativeBadge = CapacitorBadgeProvider(CapacitorBadgeConfig(plugin = plugin))
      assertEquals(BadgePermission.Prompt, nativeBadge.permission())
      assertEquals(BadgePermission.Granted, nativeBadge.requestPermission())
      assertEquals(BadgePermission.Denied, mapCapacitorBadgePermission("denied"))
      assertEquals(BadgePermission.Unsupported, mapCapacitorBadgePermission("mystery"))

      nativeBadge.setDouble(3.9)
      assertEquals(3, nativeBadge.count)
      assertEquals("set:3", calls.last())

      nativeBadge.setDouble(-5.0)
      assertEquals(0, nativeBadge.count)
      assertEquals("clear", calls.last())

      nativeBadge.set(1)
      assertEquals(2, nativeBadge.increment(1))
      assertEquals("increase", calls.last())
      assertEquals(5, nativeBadge.increment(3))
      assertEquals("set:5", calls.last())
      assertEquals(4, nativeBadge.decrement(1))
      assertEquals("decrease", calls.last())
      nativeBadge.set(1)
      assertEquals(0, nativeBadge.decrement(1))
      assertEquals("clear", calls.last())

      val state = nativeBadge.state()
      assertEquals(BadgeState(count = 0, supported = true, permissionGranted = true), state)
      assertTrue(nativeBadge.queryCapabilities().requiresPermission)

      // Web Badging API fallback
      val webCalls = mutableListOf<String>()
      val webBadger =
        object : CapacitorWebBadger {
          override suspend fun setAppBadge(count: Int) {
            webCalls.add("webSet:$count")
          }

          override suspend fun clearAppBadge() {
            webCalls.add("webClear")
          }
        }
      val webBadge = CapacitorBadgeProvider(CapacitorBadgeConfig(webBadger = webBadger))
      assertEquals(BadgePermission.Granted, webBadge.permission())
      assertFalse(webBadge.queryCapabilities().requiresPermission)
      webBadge.set(6)
      webBadge.set(0)
      assertEquals(listOf("webSet:6", "webClear"), webCalls)

      val unsupported = CapacitorBadgeProvider()
      assertFalse(unsupported.checkSupported())
      assertEquals(BadgePermission.Unsupported, unsupported.permission())
    }

  // 2. @molecule/app-clipboard-react-native
  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun reactNativeClipboardProviderRawHtmlOptionalImageAndPollingOnChange() =
    runTest {
      var storedText = ""
      var storedImage: String? = null
      val fullDriver =
        object : ReactNativeClipboardDriver {
          override fun setString(text: String) {
            storedText = text
          }

          override suspend fun getString(): String = storedText

          override suspend fun hasString(): Boolean = storedText.isNotEmpty()

          override val setImage: ((String) -> Unit) = { img -> storedImage = img }
          override val getImage: (suspend () -> String?) = { storedImage }
          override val hasImage: (suspend () -> Boolean) = { storedImage != null }
        }

      val provider =
        ReactNativeClipboardProvider(
          driver = fullDriver,
          config = ReactNativeClipboardConfig(pollForChanges = true, pollIntervalMs = 200L),
        )

      provider.write("hello")
      assertEquals("hello", provider.read())

      // HTML unsupported: writes raw HTML string and readHtmlContent returns null.
      provider.writeHtmlContent("<b>Bold</b>", fallbackText = "Bold")
      assertEquals("<b>Bold</b>", provider.read())
      assertNull(provider.readHtmlContent())

      provider.writeImageData("data:image/png;base64,AAAA")
      assertEquals("data:image/png;base64,AAAA", provider.readImageData())
      assertEquals(listOf("text/plain", "image/png"), provider.availableClipboardTypes())

      val caps = provider.queryCapabilities()
      assertTrue(caps.canReadImage)
      assertTrue(caps.canWriteImage)
      assertFalse(caps.canReadHtml)

      // Polling onChange detects changes and stops after unsubscribe.
      storedText = ""
      val events = mutableListOf<BondClipboardChangeEvent>()
      val stop = provider.watchChanges(backgroundScope) { events.add(it) }
      storedText = "first"
      advanceTimeBy(201L)
      runCurrent()
      advanceTimeBy(200L) // Unchanged -> no duplicate event
      runCurrent()
      storedText = ""
      advanceTimeBy(200L)
      runCurrent()
      stop()
      storedText = "after-stop"
      advanceTimeBy(400L)
      runCurrent()

      assertEquals(
        listOf(
          BondClipboardChangeEvent(hasContent = true, types = listOf("text/plain")),
          BondClipboardChangeEvent(hasContent = false, types = emptyList()),
        ),
        events,
      )

      // Minimal driver without optional image APIs and polling disabled
      val textOnlyDriver =
        object : ReactNativeClipboardDriver {
          override fun setString(text: String) {
            storedText = text
          }

          override suspend fun getString(): String = storedText

          override suspend fun hasString(): Boolean = storedText.isNotEmpty()
        }
      val textOnly = ReactNativeClipboardProvider(textOnlyDriver)
      assertFalse(textOnly.queryCapabilities().canReadImage)
      assertFalse(textOnly.queryCapabilities().canWriteImage)
      assertNull(textOnly.readImageData())
      val noopUnsub = textOnly.watchChanges(backgroundScope) { error("polling disabled") }
      noopUnsub()
    }

  // 3. @molecule/app-clipboard-web
  @Test
  fun webClipboardBondProviderAsyncApiLegacyFallbackAndHtmlTagStripping() =
    runTest {
      var asyncStored = ""
      val writtenItems = mutableListOf<WebClipboardItem>()
      var writeShouldThrow = false
      val legacyCopies = mutableListOf<String>()

      val richDriver =
        WebClipboardDriver(
          writeText = { text ->
            if (writeShouldThrow) throw IllegalStateException("document unfocused")
            asyncStored = text
          },
          readText = { asyncStored },
          writeItems = { items -> writtenItems.addAll(items) },
          readItems = { writtenItems.toList() },
          supportsClipboardItem = true,
          legacyExecCommandCopy = { text ->
            legacyCopies.add(text)
            true
          },
        )
      val richProvider = WebClipboardBondProvider(richDriver)
      richProvider.write("plain")
      assertEquals("plain", richProvider.read())

      // Rich HTML write stores both text/html and tag-stripped text/plain
      richProvider.writeHtmlContent("<p>Hello <b>World</b></p>")
      assertEquals(1, writtenItems.size)
      assertEquals("<p>Hello <b>World</b></p>", writtenItems[0].parts["text/html"])
      assertEquals("Hello World", writtenItems[0].parts["text/plain"])
      assertEquals("<p>Hello <b>World</b></p>", richProvider.readHtmlContent())
      assertEquals(listOf("text/html", "text/plain"), richProvider.availableClipboardTypes())
      assertTrue(richProvider.queryCapabilities().canReadHtml)

      // Fallback to legacy execCommand when writeText fails
      writeShouldThrow = true
      richProvider.write("fallback-copy")
      assertEquals(listOf("fallback-copy"), legacyCopies)

      // When legacyCopyFallback is false, error propagates instead of falling back
      val strictProvider = WebClipboardBondProvider(richDriver, WebClipboardConfig(legacyCopyFallback = false))
      assertFailsWith<IllegalStateException> { strictProvider.write("no-fallback") }

      // Without ClipboardItem, writeHtmlContent strips tags and falls back to plain text write
      var plainFallbackWritten = ""
      val plainOnlyProvider =
        WebClipboardBondProvider(
          WebClipboardDriver(
            writeText = { plainFallbackWritten = it },
            readText = { plainFallbackWritten },
            supportsClipboardItem = false,
          ),
        )
      plainOnlyProvider.writeHtmlContent("<div><em>Tag</em> Strip</div>")
      assertEquals("Tag Strip", plainFallbackWritten)
      assertFalse(plainOnlyProvider.queryCapabilities().canReadHtml)

      val unavailable = WebClipboardBondProvider(WebClipboardDriver())
      assertFailsWith<IllegalStateException> { unavailable.write("nope") }
      assertFailsWith<IllegalStateException> { unavailable.read() }
    }

  // 4. @molecule/app-haptics-capacitor
  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun capacitorHapticsProviderStyleMappingSelectionPatternPauseAndWebVibrate() =
    runTest {
      val log = mutableListOf<String>()
      val plugin =
        object : CapacitorHapticsPlugin {
          override fun impact(style: String) {
            log.add("impact:$style")
          }

          override fun notification(type: String) {
            log.add("notif:$type")
          }

          override fun vibrate(duration: Long) {
            log.add("vibrate:$duration")
          }

          override fun selectionStart() {
            log.add("sel:start")
          }

          override fun selectionChanged() {
            log.add("sel:changed")
          }

          override fun selectionEnd() {
            log.add("sel:end")
          }
        }

      val nativeHaptics = CapacitorHapticsProvider(CapacitorHapticsConfig(plugin = plugin))
      assertTrue(nativeHaptics.supported)
      nativeHaptics.impact(ImpactStyle.Light)
      nativeHaptics.impact(ImpactStyle.Soft)
      nativeHaptics.impact(ImpactStyle.Medium)
      nativeHaptics.impact(ImpactStyle.Heavy)
      nativeHaptics.impact(ImpactStyle.Rigid)
      nativeHaptics.notification(Feedback.Success)
      nativeHaptics.notification(Feedback.Warning)
      nativeHaptics.notification(Feedback.Error)
      nativeHaptics.selection()
      nativeHaptics.vibrate(150L)

      assertEquals(
        listOf(
          "impact:LIGHT",
          "impact:LIGHT",
          "impact:MEDIUM",
          "impact:HEAVY",
          "impact:HEAVY",
          "notif:SUCCESS",
          "notif:WARNING",
          "notif:ERROR",
          "sel:start",
          "sel:changed",
          "sel:end",
          "vibrate:150",
        ),
        log,
      )

      log.clear()
      nativeHaptics.playPatternAsync(
        listOf(
          Haptic.Impact(ImpactStyle.Light),
          Haptic.Pause(120L),
          Haptic.Impact(ImpactStyle.Heavy),
        ),
      )
      assertEquals(120L, currentTime)
      assertEquals(listOf("impact:LIGHT", "impact:HEAVY"), log)

      // Web vibrate fallback
      val webPatterns = mutableListOf<List<Long>>()
      val webHaptics =
        CapacitorHapticsProvider(
          CapacitorHapticsConfig(webVibrate = CapacitorWebVibrateDriver { webPatterns.add(it) }),
        )
      webHaptics.impact(ImpactStyle.Soft)
      webHaptics.impact(ImpactStyle.Medium)
      webHaptics.impact(ImpactStyle.Rigid)
      webHaptics.notification(Feedback.Error)
      webHaptics.notification(Feedback.Success)
      webHaptics.selection()
      assertEquals(
        listOf(listOf(10L), listOf(20L), listOf(35L), listOf(40L, 30L, 40L), listOf(25L), listOf(8L)),
        webPatterns,
      )
      assertTrue(webHaptics.queryCapabilities().customPatterns)

      val noHaptics = CapacitorHapticsProvider()
      assertFalse(noHaptics.supported)
      assertFalse(noHaptics.queryCapabilities().supported)
    }

  // 5. @molecule/app-keyboard-capacitor
  @Test
  fun capacitorKeyboardProviderStyleMappingInvertedScrollIosCapsAndEvents() =
    runTest {
      val calls = mutableListOf<String>()
      var showListener: ((Int) -> Unit)? = null
      var hideListener: (() -> Unit)? = null
      var removedHandles = 0

      val plugin =
        object : CapacitorKeyboardPlugin {
          override suspend fun show() {
            calls.add("show")
          }

          override suspend fun hide() {
            calls.add("hide")
          }

          override suspend fun setAccessoryBarVisible(isVisible: Boolean) {
            calls.add("accessory:$isVisible")
          }

          override suspend fun setScroll(isDisabled: Boolean) {
            calls.add("scrollDisabled:$isDisabled")
          }

          override suspend fun setStyle(style: String) {
            calls.add("style:$style")
          }

          override suspend fun setResizeMode(mode: String) {
            calls.add("resize:$mode")
          }

          override fun addWillShowListener(listener: (Int) -> Unit): CapacitorListenerHandle {
            showListener = listener
            return CapacitorListenerHandle {
              removedHandles++
              showListener = null
            }
          }

          override fun addWillHideListener(listener: () -> Unit): CapacitorListenerHandle {
            hideListener = listener
            return CapacitorListenerHandle {
              removedHandles++
              hideListener = null
            }
          }
        }

      val iosKb =
        CapacitorKeyboardProvider(
          CapacitorKeyboardConfig(
            platform = NativePlatform.Ios,
            plugin = plugin,
            screenHeightProvider = { 844 },
          ),
        )
      iosKb.setStyle(KeyboardStyle.Dark)
      iosKb.setStyle(KeyboardStyle.Light)
      iosKb.setStyle(KeyboardStyle.Default)
      iosKb.setResizeMode(KeyboardResizeMode.Body)
      iosKb.setAccessoryBar(AccessoryBarOptions(visible = false))
      // CRITICAL: enabled=true -> isDisabled=false; enabled=false -> isDisabled=true
      iosKb.setScroll(KeyboardScrollOptions(enabled = true))
      iosKb.setScroll(KeyboardScrollOptions(enabled = false))
      assertEquals(
        listOf(
          "style:DARK",
          "style:LIGHT",
          "style:DEFAULT",
          "resize:body",
          "accessory:false",
          "scrollDisabled:false",
          "scrollDisabled:true",
        ),
        calls,
      )

      val heights = mutableListOf<Int>()
      val unsubHeight = iosKb.onHeightChange { heights.add(it) }
      showListener?.invoke(336)
      assertEquals(KeyboardState(isVisible = true, height = 336, screenHeight = 844), iosKb.getState())
      hideListener?.invoke()
      assertEquals(KeyboardState(isVisible = false, height = 0, screenHeight = 844), iosKb.getState())
      assertEquals(listOf(336, 0), heights)
      unsubHeight()
      assertEquals(2, removedHandles)

      // iOS-only capability flags vs Android vs Web
      val iosCaps = iosKb.getCapabilities()
      assertTrue(iosCaps.supported && iosCaps.canSetStyle && iosCaps.canControlScroll && iosCaps.canSetResizeMode)
      val androidCaps =
        CapacitorKeyboardProvider(CapacitorKeyboardConfig(platform = NativePlatform.Android, plugin = plugin))
          .getCapabilities()
      assertTrue(androidCaps.supported && androidCaps.canShowHide)
      assertFalse(androidCaps.canSetStyle)
      assertFalse(androidCaps.canSetResizeMode)
      assertFalse(androidCaps.canControlAccessoryBar)
      assertFalse(androidCaps.canControlScroll)
      val webCaps = CapacitorKeyboardProvider(CapacitorKeyboardConfig(platform = NativePlatform.Web)).getCapabilities()
      assertFalse(webCaps.supported)
    }

  // 6. @molecule/app-keyboard-react-native
  @Test
  fun reactNativeKeyboardProviderDismissScreenHeightDeltaAndDidEvents() =
    runTest {
      var dismissCalls = 0
      val listeners = mutableMapOf<String, MutableList<(ReactNativeKeyboardEvent) -> Unit>>()
      val driver =
        object : ReactNativeKeyboardDriver {
          override fun dismiss() {
            dismissCalls++
          }

          override fun screenHeight(): Int = 900

          override fun addListener(
            eventName: String,
            callback: (ReactNativeKeyboardEvent) -> Unit,
          ): () -> Unit {
            listeners.getOrPut(eventName) { mutableListOf() }.add(callback)
            return { listeners[eventName]?.remove(callback) }
          }
        }

      val provider = ReactNativeKeyboardProvider(driver)
      val shown = mutableListOf<KeyboardShowEvent>()
      val hidden = mutableListOf<KeyboardHideEvent>()
      val unsubShow = provider.onShow { shown.add(it) }
      val unsubHide = provider.onHide { hidden.add(it) }

      // toggle while hidden is a no-op (RN cannot programmatically show)
      provider.show()
      provider.toggle()
      assertEquals(0, dismissCalls)

      listeners["keyboardDidShow"]?.forEach { it(ReactNativeKeyboardEvent(keyboardHeight = 320, duration = 250)) }
      assertTrue(provider.isVisible())
      assertEquals(KeyboardState(isVisible = true, height = 320, screenHeight = 580), provider.getState())
      assertEquals(listOf(KeyboardShowEvent(keyboardHeight = 320, animationDuration = 250)), shown)

      // toggle while visible calls dismiss()
      provider.toggle()
      assertEquals(1, dismissCalls)

      listeners["keyboardDidHide"]?.forEach { it(ReactNativeKeyboardEvent(duration = 180)) }
      assertFalse(provider.isVisible())
      assertEquals(KeyboardState(isVisible = false, height = 0, screenHeight = 900), provider.getState())
      assertEquals(listOf(KeyboardHideEvent(animationDuration = 180)), hidden)

      unsubShow()
      unsubHide()
      val caps = provider.getCapabilities()
      assertTrue(caps.supported)
      assertFalse(caps.canShowHide)
      assertFalse(caps.canSetStyle)
    }

  // 7. @molecule/app-lifecycle-capacitor
  @Test
  fun capacitorLifecycleProviderStateDedupNetworkNormalizationLaunchUrlAndPagehide() =
    runTest {
      var appStateCb: ((Boolean) -> Unit)? = null
      var urlCb: ((String) -> Unit)? = null
      var netCb: ((CapacitorRawNetworkStatus) -> Unit)? = null
      var pageHideCb: (() -> Unit)? = null
      var removed = 0

      val appPlugin =
        object : CapacitorAppPlugin {
          override suspend fun getLaunchUrl(): String = "molecule://launch/home"

          override fun addAppStateChangeListener(listener: (Boolean) -> Unit): CapacitorListenerHandle {
            appStateCb = listener
            return CapacitorListenerHandle { removed++ }
          }

          override fun addAppUrlOpenListener(listener: (String) -> Unit): CapacitorListenerHandle {
            urlCb = listener
            return CapacitorListenerHandle { removed++ }
          }
        }
      val netPlugin =
        object : CapacitorNetworkPlugin {
          override suspend fun getStatus(): CapacitorRawNetworkStatus =
            CapacitorRawNetworkStatus(connected = true, connectionType = "cellular")

          override fun addNetworkStatusChangeListener(listener: (CapacitorRawNetworkStatus) -> Unit): CapacitorListenerHandle {
            netCb = listener
            return CapacitorListenerHandle { removed++ }
          }
        }
      val pageHide =
        CapacitorPageHideSource { listener ->
          pageHideCb = listener
          val unsub: () -> Unit = {
            removed++
            pageHideCb = null
          }
          unsub
        }

      val provider =
        CapacitorLifecycleProvider(
          CapacitorLifecycleConfig(
            app = appPlugin,
            network = netPlugin,
            pageHideSource = pageHide,
            clock = { 999L },
          ),
        )

      val stateEvents = mutableListOf<AppStateChange>()
      provider.onAppStateChange { stateEvents.add(it) }
      // Starts Active; active -> active is deduplicated!
      appStateCb?.invoke(true)
      appStateCb?.invoke(false)
      appStateCb?.invoke(false) // Duplicate background ignored!
      appStateCb?.invoke(true)
      assertEquals(
        listOf(
          AppStateChange(AppState.Active, AppState.Background, 999L),
          AppStateChange(AppState.Background, AppState.Active, 999L),
        ),
        stateEvents,
      )

      val netStatus = provider.fetchNetworkStatus()
      assertEquals(ConnectionType.Cellular, netStatus.connectionType)
      assertEquals(true, netStatus.metered)

      val netEvents = mutableListOf<NetworkStatus>()
      provider.onNetworkChange { netEvents.add(it) }
      netCb?.invoke(CapacitorRawNetworkStatus(connected = true, connectionType = "wifi"))
      assertEquals(false, netEvents.single().metered)
      assertEquals(ConnectionType.Wifi, netEvents.single().connectionType)

      assertEquals(LaunchInfo(coldStart = true, url = "molecule://launch/home"), provider.fetchLaunchInfo())

      val urls = mutableListOf<String>()
      provider.onUrlOpen { urls.add(it) }
      urlCb?.invoke("molecule://open/42")
      assertEquals(listOf("molecule://open/42"), urls)

      var terminated = 0
      provider.onTerminate { terminated++ }
      pageHideCb?.invoke()
      assertEquals(1, terminated)

      provider.close()
      assertEquals(4, removed)
    }

  // 8. @molecule/app-lifecycle-react-native
  @Test
  fun reactNativeLifecycleProviderAppStateLinkingMemoryWarningAndHead204Probe() =
    runTest {
      var appChangeCb: ((String?) -> Unit)? = null
      var memCb: ((String?) -> Unit)? = null
      var linkCb: ((String) -> Unit)? = null
      var cleaned = 0

      val driver =
        object : ReactNativeLifecycleDriver {
          override val currentAppState: String = "active"

          override fun addAppStateListener(
            event: String,
            callback: (String?) -> Unit,
          ): () -> Unit {
            if (event == "change") appChangeCb = callback
            if (event == "memoryWarning") memCb = callback
            return { cleaned++ }
          }

          override fun addLinkingUrlListener(callback: (String) -> Unit): () -> Unit {
            linkCb = callback
            return { cleaned++ }
          }

          override suspend fun getInitialUrl(): String = "rnapp://initial"
        }

      var probeCode = 204
      var probeThrows = false
      val probe =
        ConnectivityProbe { _, _ ->
          if (probeThrows) throw IllegalStateException("offline")
          probeCode
        }

      val provider =
        ReactNativeLifecycleProvider(
          driver = driver,
          connectivityProbe = probe,
          config = ReactNativeLifecycleConfig(clock = { 500L }),
        )

      assertEquals(AppState.Active, provider.state)
      val transitions = mutableListOf<AppStateChange>()
      val urls = mutableListOf<String>()
      var warnings = 0
      provider.onAppStateChange { transitions.add(it) }
      provider.onUrlOpen { urls.add(it) }
      provider.onMemoryWarning { warnings++ }

      appChangeCb?.invoke("inactive")
      appChangeCb?.invoke("background")
      assertEquals(AppState.Background, provider.state)
      assertEquals(
        listOf(
          AppStateChange(AppState.Active, AppState.Inactive, 500L),
          AppStateChange(AppState.Inactive, AppState.Background, 500L),
        ),
        transitions,
      )

      linkCb?.invoke("rnapp://profile/7")
      assertEquals(listOf("rnapp://profile/7"), urls)
      memCb?.invoke(null)
      assertEquals(1, warnings)
      assertEquals(LaunchInfo(coldStart = true, url = "rnapp://initial"), provider.fetchLaunchInfo())

      assertTrue(provider.probeNetworkStatus().connected)
      probeCode = 500
      assertFalse(provider.probeNetworkStatus().connected)
      probeThrows = true
      assertFalse(provider.probeNetworkStatus().connected)

      provider.close()
      assertEquals(3, cleaned)
    }

  // 9. @molecule/app-network-react-native
  @Test
  fun reactNativeNetworkProviderNetInfoMappingRefcountTeardownAndConnectivityProbe() =
    runTest {
      var activeListener: ((ReactNativeNetInfoState) -> Unit)? = null
      var attachCount = 0
      var detachCount = 0
      val driver =
        object : ReactNativeNetInfoDriver {
          override suspend fun fetch(): ReactNativeNetInfoState =
            ReactNativeNetInfoState(
              isConnected = true,
              type = "cellular",
              cellularGeneration = "5g",
              isConnectionExpensive = true,
            )

          override fun addEventListener(listener: (ReactNativeNetInfoState) -> Unit): () -> Unit {
            attachCount++
            activeListener = listener
            return {
              detachCount++
              activeListener = null
            }
          }
        }

      var headStatus = 204
      val probe = ConnectivityProbe { _, _ -> headStatus }
      val provider = ReactNativeNetworkProvider(driver, probe)

      val snapshot = provider.fetchStatus()
      assertTrue(snapshot.status.connected)
      assertEquals(ConnectionType.Cellular, snapshot.status.connectionType)
      assertEquals(BondCellularGeneration.FiveG, snapshot.cellularGeneration)
      assertEquals(true, snapshot.status.metered)
      // Non-cellular omits cellularGeneration
      assertNull(
        toReactNativeNetworkSnapshot(
          ReactNativeNetInfoState(isConnected = true, type = "wifi", cellularGeneration = "4g", isConnectionExpensive = false),
        ).cellularGeneration,
      )

      // Shared listener refcount: 3 subscribers share ONE NetInfo listener.
      val changes = mutableListOf<BondNetworkChangeEvent>()
      var onlineHits = 0
      var offlineHits = 0
      val u1 = provider.subscribeChanges { changes.add(it) }
      val u2 = provider.subscribeOnline { onlineHits++ }
      val u3 = provider.subscribeOffline { offlineHits++ }
      assertEquals(1, attachCount)

      activeListener?.invoke(ReactNativeNetInfoState(isConnected = false, type = "none"))
      activeListener?.invoke(
        ReactNativeNetInfoState(isConnected = true, type = "wifi", isConnectionExpensive = false),
      )
      assertEquals(2, changes.size)
      assertTrue(changes[0].connectivityChanged && changes[0].connectionTypeChanged)
      assertEquals(1, offlineHits)
      assertEquals(1, onlineHits)
      assertEquals(ConnectionType.Wifi, provider.status.connectionType)

      // Teardown happens ONLY when last subscriber unsubscribes.
      u1()
      u2()
      assertEquals(0, detachCount)
      u3()
      assertEquals(1, detachCount)

      // Re-subscribing re-attaches cleanly.
      val u4 = provider.subscribeOnline {}
      assertEquals(2, attachCount)
      u4()
      assertEquals(2, detachCount)

      assertTrue(provider.probeConnectivity())
      headStatus = 503
      assertFalse(provider.probeConnectivity("https://example.com/health"))

      val caps = provider.queryCapabilities()
      assertTrue(caps.supported && caps.canDetectCellularGeneration && caps.canDetectMetered)
      assertFalse(caps.canEstimateSpeed)
    }

  // 10. @molecule/app-push-capacitor
  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun capacitorPushProviderFnv1aIdsAndroidChannelOnceTimeoutAndDeliveredFiltering() =
    runTest {
      // Exact FNV-1a 32-bit parity with upstream JS
      assertEquals(42, capacitorNumericNotificationId("42"))
      assertEquals(1798380106, capacitorNumericNotificationId("reminder-1"))
      assertEquals(220460165, capacitorNumericNotificationId("abc"))

      val createdChannels = mutableListOf<CapacitorPushChannel>()
      val removedDeliveredBatches = mutableListOf<List<String>>()
      val delivered =
        listOf(
          CapacitorPushNotificationPayload(id = "n1", title = "One"),
          CapacitorPushNotificationPayload(id = "n2", title = "Two"),
        )
      var regListener: ((String) -> Unit)? = null
      var errListener: ((String) -> Unit)? = null
      var autoReplyToken: String? = "fcm-cap-token-1"

      val pushPlugin =
        object : CapacitorPushNotificationsPlugin {
          override suspend fun checkPermissions(): String = "prompt-with-rationale"

          override suspend fun requestPermissions(): String = "granted"

          override fun triggerRegister() {
            autoReplyToken?.let { token -> regListener?.invoke(token) }
          }

          override suspend fun getDeliveredNotifications(): List<CapacitorPushNotificationPayload> = delivered

          override suspend fun removeDeliveredNotifications(notifications: List<CapacitorPushNotificationPayload>) {
            removedDeliveredBatches.add(notifications.map { it.id })
          }

          override suspend fun removeAllDeliveredNotifications() {}

          override suspend fun createChannel(channel: CapacitorPushChannel) {
            createdChannels.add(channel)
          }

          override fun addRegistrationListener(listener: (String) -> Unit): CapacitorListenerHandle {
            regListener = listener
            return CapacitorListenerHandle { regListener = null }
          }

          override fun addRegistrationErrorListener(listener: (String) -> Unit): CapacitorListenerHandle {
            errListener = listener
            return CapacitorListenerHandle { errListener = null }
          }

          override fun addNotificationReceivedListener(listener: (CapacitorPushNotificationPayload) -> Unit): CapacitorListenerHandle =
            CapacitorListenerHandle {}

          override fun addNotificationActionListener(listener: (CapacitorPushActionPayload) -> Unit): CapacitorListenerHandle =
            CapacitorListenerHandle {}
        }

      val scheduledLocal = mutableListOf<CapacitorLocalNotificationRequest>()
      val cancelledLocalIds = mutableListOf<Int>()
      val localPlugin =
        object : CapacitorLocalNotificationsPlugin {
          override suspend fun schedule(notifications: List<CapacitorLocalNotificationRequest>) {
            scheduledLocal.addAll(notifications)
          }

          override suspend fun cancel(ids: List<Int>) {
            cancelledLocalIds.addAll(ids)
          }

          override suspend fun getPending(): List<CapacitorLocalNotificationRequest> = scheduledLocal.toList()
        }

      val provider =
        CapacitorPushProvider(
          CapacitorPushConfig(
            androidChannelId = "alerts",
            androidChannelName = "Alerts",
            registrationTimeoutMs = 500L,
            platform = PushPlatform.Android,
            pushNotifications = pushPlugin,
            localNotifications = localPlugin,
            clock = { 777L },
          ),
        )

      assertEquals(PushPermissionStatus.Prompt, provider.checkPermission())
      assertEquals(PushPermissionStatus.Granted, provider.requestPermission())

      // Channel created ONCE across repeated register() calls on Android
      val tok1 = provider.register()
      assertEquals(PushToken("fcm-cap-token-1", PushPlatform.Android, 777L), tok1)
      provider.register()
      assertEquals(1, createdChannels.size)
      assertEquals("alerts", createdChannels[0].id)

      // Registration timeout rejects cleanly when plugin never replies
      autoReplyToken = null
      val timeoutJob = async { assertFailsWith<IllegalStateException> { provider.register() } }
      runCurrent()
      advanceTimeBy(501L)
      runCurrent()
      val timeoutError = timeoutJob.await()
      assertTrue(timeoutError.message.orEmpty().contains("timed out"))
      assertNull(errListener)

      // Local scheduling hashes non-numeric ID with FNV-1a and attaches Android channel
      val schedId = provider.scheduleLocal(LocalNotificationOptions(id = "reminder-1", title = "Drink water"))
      assertEquals("1798380106", schedId)
      assertEquals("alerts", scheduledLocal.single().channelId)
      provider.cancelLocal("reminder-1")
      assertEquals(listOf(1798380106), cancelledLocalIds)

      // removeDelivered filters to matching IDs only
      provider.removeDelivered(listOf("n2", "missing"))
      assertEquals(listOf(listOf("n2")), removedDeliveredBatches)
    }

  // 11. @molecule/app-push-react-native
  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun reactNativePushProviderSeparateTokensEasProjectIdAndroidChannelAndForeground() =
    runTest {
      var expoTokenCounter = 0
      val seenProjectIds = mutableListOf<String?>()
      val createdChannels = mutableListOf<Pair<String, String>>()
      val foregroundPolicies = mutableListOf<ExpoForegroundPolicy>()
      val scheduledRequests = mutableListOf<ExpoScheduleRequest>()
      var deviceTokenListener: ((String) -> Unit)? = null
      var unregisteredCount = 0

      fun buildDriver(platform: PushPlatform) =
        object : ReactNativePushDriver {
          override val platform: PushPlatform = platform
          override val constantsProjectId: String = "eas-from-constants"

          override suspend fun getPermissions(): String = "undetermined"

          override suspend fun requestPermissions(): String = "granted"

          override suspend fun getExpoPushToken(projectId: String?): String {
            seenProjectIds.add(projectId)
            expoTokenCounter++
            return "ExponentPushToken[tok-$expoTokenCounter]"
          }

          override suspend fun unregisterForNotifications() {
            unregisteredCount++
          }

          override suspend fun setNotificationChannel(
            channelId: String,
            name: String,
          ) {
            createdChannels.add(channelId to name)
          }

          override fun setNotificationHandler(policy: ExpoForegroundPolicy) {
            foregroundPolicies.add(policy)
          }

          override fun addNotificationReceivedListener(listener: (ExpoNotificationData) -> Unit): () -> Unit = {}

          override fun addNotificationResponseListener(listener: (ExpoNotificationResponseData) -> Unit): () -> Unit = {}

          override fun addDevicePushTokenListener(listener: (String) -> Unit): () -> Unit {
            deviceTokenListener = listener
            return { deviceTokenListener = null }
          }

          override suspend fun scheduleNotification(request: ExpoScheduleRequest): String {
            scheduledRequests.add(request)
            return "sched-1"
          }

          override suspend fun cancelScheduledNotification(id: String) {}

          override suspend fun cancelAllScheduledNotifications() {}

          override suspend fun getAllScheduledNotifications(): List<ExpoNotificationData> = emptyList()

          override suspend fun getPresentedNotifications(): List<ExpoNotificationData> = emptyList()

          override suspend fun dismissNotification(id: String) {}

          override suspend fun dismissAllNotifications() {}

          override suspend fun setBadgeCount(count: Int) {}

          override suspend fun getBadgeCount(): Int = 0
        }

      // Android provider with explicit projectId + Android channel + foreground handler
      val androidProvider =
        ReactNativePushProvider(
          driver = buildDriver(PushPlatform.Android),
          config =
            ReactNativePushConfig(
              androidChannelId = "chat",
              androidChannelName = "Chat Messages",
              projectId = "explicit-eas-id",
              handleForeground = true,
              clock = { 100L },
            ),
          scope = this,
        )
      assertEquals(PushPermissionStatus.Default, androidProvider.checkPermission())
      val initialToken = androidProvider.register()
      assertEquals("ExponentPushToken[tok-1]", initialToken.value)
      assertEquals(listOf<String?>("explicit-eas-id"), seenProjectIds)
      assertEquals(listOf("chat" to "Chat Messages"), createdChannels)

      // Foreground handler configured on onNotificationReceived
      val unsubRecv = androidProvider.onNotificationReceived {}
      assertEquals(1, foregroundPolicies.size)
      assertTrue(foregroundPolicies[0].shouldShowAlert && foregroundPolicies[0].shouldPlaySound)
      unsubRecv()

      // Device token roll keeps raw native token separate and refreshes Expo token!
      val refreshedTokens = mutableListOf<PushToken>()
      val unsubTok = androidProvider.onTokenChange { refreshedTokens.add(it) }
      deviceTokenListener?.invoke("raw-fcm-device-token-xyz")
      advanceUntilIdle()
      assertEquals("raw-fcm-device-token-xyz", androidProvider.nativeDeviceToken)
      assertEquals("ExponentPushToken[tok-2]", androidProvider.getToken()?.value)
      assertEquals(listOf("ExponentPushToken[tok-2]"), refreshedTokens.map { it.value })
      unsubTok()

      // Android local notification attaches channelId
      androidProvider.scheduleLocal(LocalNotificationOptions(title = "Ping", sound = "chime.wav"))
      assertEquals("chat", scheduledRequests.last().trigger?.channelId)
      assertEquals("chime.wav", scheduledRequests.last().sound)

      // Unregister clears BOTH Expo token and native device token
      androidProvider.unregister()
      assertEquals(1, unregisteredCount)
      assertNull(androidProvider.getToken())
      assertNull(androidProvider.nativeDeviceToken)

      // iOS provider falls back to constantsProjectId and omits channelId on scheduleLocal
      val iosProvider =
        ReactNativePushProvider(
          driver = buildDriver(PushPlatform.Ios),
          config = ReactNativePushConfig(androidChannelId = "chat", handleForeground = false),
        )
      iosProvider.register()
      assertEquals("eas-from-constants", seenProjectIds.last())
      iosProvider.scheduleLocal(LocalNotificationOptions(title = "iOS Ping"))
      assertNull(scheduledRequests.last().trigger)
      iosProvider.onNotificationReceived {}
      assertEquals(1, foregroundPolicies.size) // handleForeground=false did not install handler
    }

  // 12. @molecule/app-share-capacitor
  @Test
  fun capacitorShareProviderCancelDetectionFileMappingAndWebFallback() =
    runTest {
      val payloads = mutableListOf<CapacitorSharePayload>()
      var nextError: Exception? = null
      val plugin =
        object : CapacitorSharePlugin {
          override suspend fun canShare(): Boolean = true

          override suspend fun share(payload: CapacitorSharePayload): String {
            payloads.add(payload)
            nextError?.let { throw it }
            return "com.apple.UIKit.activity.Message"
          }
        }

      val provider = CapacitorShareProvider(CapacitorShareConfig(plugin = plugin))
      val file = PickedFile(name = "file:///tmp/photo.png", size = 4L, type = "image/png", read = { ByteArray(4) })
      val ok = provider.share(ShareOptions(title = "Photo", text = "Look", files = listOf(file)))
      assertEquals(ShareResult(completed = true, activityType = "com.apple.UIKit.activity.Message"), ok)
      assertEquals(listOf("file:///tmp/photo.png"), payloads.single().files)

      // AbortError and /cancel/i return completed=false with NO error message
      nextError = ShareAbortException("AbortError", "Aborted")
      assertEquals(ShareResult(completed = false, error = null), provider.shareText("hi"))
      nextError = IllegalStateException("User Canceled Share Sheet")
      assertEquals(ShareResult(completed = false, error = null), provider.shareText("hi"))

      // Non-cancel errors preserve error message
      nextError = IllegalStateException("Share target failed")
      assertEquals(ShareResult(completed = false, error = "Share target failed"), provider.shareText("hi"))

      // Web Share fallback
      val webShared = mutableListOf<String?>()
      val webProvider =
        CapacitorShareProvider(
          CapacitorShareConfig(
            webShare =
              object : WebShareDriver {
                override suspend fun share(
                  title: String?,
                  text: String?,
                  url: String?,
                ) {
                  webShared.add(url)
                }
              },
          ),
        )
      assertEquals(ShareResult(completed = true), webProvider.shareUrl("https://molecule.dev"))
      assertEquals(listOf<String?>("https://molecule.dev"), webShared)
      val webCaps = webProvider.checkCapabilities()
      assertTrue(webCaps.supported)
      assertFalse(webCaps.fileSharing)

      val unsupported = CapacitorShareProvider()
      assertFalse(unsupported.shareText("x").completed)
      assertNotNull(unsupported.shareText("x").error)
    }

  // 13. @molecule/app-splash-screen-capacitor
  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun capacitorSplashScreenProviderConfigurableDefaultsAndAnimatingGuard() =
    runTest {
      val shownOptions = mutableListOf<SplashScreenShowOptions>()
      val hiddenOptions = mutableListOf<SplashScreenHideOptions?>()
      var gate: CompletableDeferred<Unit>? = null
      var failHide = false

      val plugin =
        object : CapacitorSplashScreenPlugin {
          override suspend fun show(options: SplashScreenShowOptions) {
            shownOptions.add(options)
            gate?.await()
          }

          override suspend fun hide(options: SplashScreenHideOptions?) {
            hiddenOptions.add(options)
            gate?.await()
            if (failHide) throw IllegalStateException("hide failed")
          }
        }

      val provider =
        CapacitorSplashScreenProvider(
          CapacitorSplashScreenConfig(defaultFadeOutDuration = 250L, plugin = plugin),
        )
      assertEquals(SplashScreenState(visible = false, animating = false), provider.getState())

      provider.configure(
        SplashScreenConfig(
          fadeInDuration = 100L,
          showDuration = 1500L,
          autoHide = false,
          fadeOutDuration = 400L,
        ),
      )

      // Animating flag is true while plugin.show is in-flight, false after completion
      val showGate = CompletableDeferred<Unit>()
      gate = showGate
      val showJob = launch { provider.show() }
      runCurrent()
      assertTrue(provider.getState().animating)
      showGate.complete(Unit)
      showJob.join()

      assertEquals(SplashScreenState(visible = true, animating = false), provider.getState())
      assertEquals(
        SplashScreenShowOptions(
          autoHide = false,
          showDuration = 1500L,
          fadeInDuration = 100L,
          fadeOutDuration = 400L,
        ),
        shownOptions.single(),
      )

      // hide() resets animating even when plugin throws
      gate = null
      failHide = true
      assertFailsWith<IllegalStateException> { provider.hide() }
      assertEquals(SplashScreenState(visible = true, animating = false), provider.getState())
      assertEquals(400L, hiddenOptions.single()?.fadeOutDuration)

      failHide = false
      provider.hide(SplashScreenHideOptions(fadeOutDuration = 50L))
      assertEquals(SplashScreenState(visible = false, animating = false), provider.getState())
      assertEquals(50L, hiddenOptions.last()?.fadeOutDuration)
      assertTrue(provider.getCapabilities().configurable)
    }

  // 14. @molecule/app-splash-screen-react-native
  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun reactNativeSplashScreenProviderPreventAutoHideStartsVisibleAndHideAnimatingGuard() =
    runTest {
      var initPreventCalls = 0
      var asyncPreventCalls = 0
      var hideGate: CompletableDeferred<Unit>? = null

      val driver =
        object : ReactNativeSplashScreenDriver {
          override fun onPreventAutoHideInit() {
            initPreventCalls++
          }

          override suspend fun preventAutoHideAsync(): Boolean {
            asyncPreventCalls++
            return true
          }

          override suspend fun hideAsync(): Boolean {
            hideGate?.await()
            return true
          }
        }

      val provider =
        ReactNativeSplashScreenProvider(
          driver = driver,
          config = ReactNativeSplashScreenConfig(preventAutoHide = true),
          scope = backgroundScope,
        )
      runCurrent()
      assertEquals(1, initPreventCalls)
      assertEquals(1, asyncPreventCalls)
      assertTrue(provider.isVisible())

      val gate = CompletableDeferred<Unit>()
      hideGate = gate
      val hideJob = launch { provider.hide() }
      runCurrent()
      assertTrue(provider.getState().animating)
      gate.complete(Unit)
      hideJob.join()
      assertEquals(SplashScreenState(visible = false, animating = false), provider.getState())

      provider.show()
      assertTrue(provider.isVisible())
      assertEquals(2, asyncPreventCalls)

      // preventAutoHide = false skips init call
      ReactNativeSplashScreenProvider(driver, ReactNativeSplashScreenConfig(preventAutoHide = false), backgroundScope)
      runCurrent()
      assertEquals(1, initPreventCalls)
      assertFalse(provider.getCapabilities().configurable)
    }

  // 15. @molecule/app-status-bar-capacitor
  @Test
  fun capacitorStatusBarProviderInvertedStyleMappingAnimationsHeightAndPlatformCaps() =
    runTest {
      val calls = mutableListOf<String>()
      var nativeInfo = CapacitorStatusBarInfo(visible = true, style = "LIGHT", color = "#ffffff", overlays = false)
      val plugin =
        object : CapacitorStatusBarPlugin {
          override suspend fun setStyle(style: String) {
            calls.add("style:$style")
            nativeInfo = nativeInfo.copy(style = style)
          }

          override suspend fun setBackgroundColor(color: String) {
            calls.add("color:$color")
            nativeInfo = nativeInfo.copy(color = color)
          }

          override suspend fun show(animation: String) {
            calls.add("show:$animation")
            nativeInfo = nativeInfo.copy(visible = true)
          }

          override suspend fun hide(animation: String) {
            calls.add("hide:$animation")
            nativeInfo = nativeInfo.copy(visible = false)
          }

          override suspend fun setOverlaysWebView(overlay: Boolean) {
            calls.add("overlay:$overlay")
            nativeInfo = nativeInfo.copy(overlays = overlay)
          }

          override suspend fun getInfo(): CapacitorStatusBarInfo = nativeInfo
        }

      val androidBar =
        CapacitorStatusBarProvider(
          CapacitorStatusBarConfig(platform = NativePlatform.Android, plugin = plugin),
        )

      // CRITICAL style inversion: dark icons -> Capacitor LIGHT; light icons -> Capacitor DARK
      androidBar.setStyle(StatusBarStyle.Dark)
      assertEquals(StatusBarStyle.Dark, androidBar.getState().style)
      androidBar.setStyle(StatusBarStyle.Light)
      assertEquals(StatusBarStyle.Light, androidBar.getState().style)
      androidBar.setStyle(StatusBarStyle.Default)
      androidBar.show(StatusBarAnimation.Fade)
      androidBar.hide(StatusBarAnimation.Slide)
      androidBar.show(null)
      androidBar.setBackgroundColor("#123456")
      androidBar.setOverlaysWebView(true)

      assertEquals(
        listOf(
          "style:LIGHT",
          "style:DARK",
          "style:DEFAULT",
          "show:FADE",
          "hide:SLIDE",
          "show:NONE",
          "color:#123456",
          "overlay:true",
        ),
        calls,
      )
      assertEquals(0, androidBar.getHeight())
      assertEquals(0, androidBar.getState().height)

      val androidCaps = androidBar.getCapabilities()
      assertTrue(androidCaps.supported && androidCaps.canSetBackgroundColor)
      assertFalse(androidCaps.supportsAnimation)

      val iosCaps =
        CapacitorStatusBarProvider(CapacitorStatusBarConfig(platform = NativePlatform.Ios, plugin = plugin))
          .getCapabilities()
      assertTrue(iosCaps.supported && iosCaps.supportsAnimation)
      assertFalse(iosCaps.canSetBackgroundColor)

      val webCaps = CapacitorStatusBarProvider(CapacitorStatusBarConfig(platform = NativePlatform.Web)).getCapabilities()
      assertFalse(webCaps.supported)
    }

  // 16. @molecule/app-status-bar-react-native
  @Test
  fun reactNativeStatusBarProviderBarStylesInitialConfigAndroidGateAndCurrentHeight() =
    runTest {
      fun buildDriver(
        platform: NativePlatform,
        height: Int?,
        log: MutableList<String>,
      ) = object : ReactNativeStatusBarDriver {
        override val platform: NativePlatform = platform
        override val currentHeight: Int? = height

        override fun setBackgroundColor(
          color: String,
          animated: Boolean,
        ) {
          log.add("bg:$color:$animated")
        }

        override fun setBarStyle(
          style: String,
          animated: Boolean,
        ) {
          log.add("style:$style:$animated")
        }

        override fun setHidden(
          hidden: Boolean,
          animation: String,
        ) {
          log.add("hidden:$hidden:$animation")
        }

        override fun setTranslucent(translucent: Boolean) {
          log.add("translucent:$translucent")
        }
      }

      // Android applies BOTH initialStyle and initialBackgroundColor
      val androidLog = mutableListOf<String>()
      val androidBar =
        ReactNativeStatusBarProvider(
          driver = buildDriver(NativePlatform.Android, 28, androidLog),
          bondConfig =
            ReactNativeStatusBarConfig(
              initialStyle = StatusBarStyle.Light,
              initialBackgroundColor = "#222222",
              animated = true,
            ),
        )
      assertEquals(listOf("style:light-content:true", "bg:#222222:true"), androidLog)
      assertEquals(28, androidBar.getHeight())
      assertEquals(
        StatusBarState(
          visible = true,
          backgroundColor = "#222222",
          style = StatusBarStyle.Light,
          overlaysWebView = false,
          height = 28,
        ),
        androidBar.getState(),
      )

      androidBar.setStyle(StatusBarStyle.Dark)
      androidBar.setStyle(StatusBarStyle.Default)
      androidBar.hide(StatusBarAnimation.Fade)
      androidBar.show(StatusBarAnimation.Slide)
      androidBar.setOverlaysWebView(true)
      assertEquals(
        listOf(
          "style:light-content:true",
          "bg:#222222:true",
          "style:dark-content:true",
          "style:default:true",
          "hidden:true:fade",
          "hidden:false:slide",
          "translucent:true",
        ),
        androidLog,
      )
      assertTrue(androidBar.getCapabilities().canSetBackgroundColor)
      assertTrue(androidBar.getCapabilities().canSetOverlay)

      // iOS applies initialStyle ONLY and skips Android-only initialBackgroundColor
      val iosLog = mutableListOf<String>()
      val iosBar =
        ReactNativeStatusBarProvider(
          driver = buildDriver(NativePlatform.Ios, null, iosLog),
          bondConfig =
            ReactNativeStatusBarConfig(
              initialStyle = StatusBarStyle.Dark,
              initialBackgroundColor = "#ffffff",
              animated = false,
            ),
        )
      assertEquals(listOf("style:dark-content:false"), iosLog)
      assertEquals(0, iosBar.getHeight())
      assertFalse(iosBar.getCapabilities().canSetBackgroundColor)
      assertFalse(iosBar.getCapabilities().canSetOverlay)
      assertTrue(iosBar.getCapabilities().canSetStyle)
    }
}
