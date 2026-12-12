package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlin.math.PI
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PartialNativeParityTest {
  @Test
  fun batteryUtilitiesCapabilitiesAndChangeEventsMatchContract() =
    runTest {
      val flow = MutableStateFlow(BatteryStatus(0.5, ChargingState.Discharging))
      val provider =
        object : BatteryProvider {
          override val status: BatteryStatus get() = flow.value
          override val readings = flow
          override val capabilities =
            BatteryCapabilities(
              supported = true,
              hasChargingTime = true,
              hasDischargingTime = true,
              hasLowPowerMode = true,
            )
        }
      assertEquals(33, batteryPercentage(0.333))
      assertEquals(67, batteryPercentage(0.666))
      assertEquals("50%", batteryLevelText(0.5))
      assertEquals("Charging", batteryChargingStateText(ChargingState.Charging))
      assertEquals("On battery", batteryChargingStateText(ChargingState.Discharging))
      assertEquals("Full", batteryChargingStateText(ChargingState.Full))
      assertEquals("Not charging", batteryChargingStateText(ChargingState.NotCharging))
      assertEquals("Unknown", batteryChargingStateText(ChargingState.Unknown))
      assertEquals("custom", batteryChargingStateText(ChargingState.Full) { k, _ -> if (k == "battery.full") "custom" else "" })

      assertEquals("2h 5m", formatBatteryRemainingTime(7500.0))
      assertEquals("45m", formatBatteryRemainingTime(2700.0))
      assertEquals("Unknown", formatBatteryRemainingTime(0.0))
      assertEquals("Unknown", formatBatteryRemainingTime(Double.NaN))
      assertEquals("Unknown", formatBatteryRemainingTime(Double.POSITIVE_INFINITY))

      assertEquals("battery-charging", batteryIcon(BatteryStatus(0.1, ChargingState.Charging)))
      assertEquals("battery-full", batteryIcon(BatteryStatus(0.95, ChargingState.Discharging)))
      assertEquals("battery-three-quarters", batteryIcon(BatteryStatus(0.75, ChargingState.Discharging)))
      assertEquals("battery-half", batteryIcon(BatteryStatus(0.50, ChargingState.Discharging)))
      assertEquals("battery-quarter", batteryIcon(BatteryStatus(0.25, ChargingState.Discharging)))
      assertEquals("battery-empty", batteryIcon(BatteryStatus(0.10, ChargingState.Discharging)))
      assertTrue(isBatteryAboveThreshold(0.5, 0.2))
      assertFalse(isBatteryAboveThreshold(0.2, 0.2))

      val events = mutableListOf<BatteryChangeEvent>()
      val job = launch { provider.batteryChanges.take(2).toList(events) }
      testScheduler.runCurrent()
      flow.value = BatteryStatus(0.4, ChargingState.Discharging)
      testScheduler.runCurrent()
      flow.value = BatteryStatus(0.4, ChargingState.Charging)
      testScheduler.runCurrent()
      job.join()
      assertTrue(events[0].levelChanged)
      assertFalse(events[0].chargingChanged)
      assertFalse(events[1].levelChanged)
      assertTrue(events[1].chargingChanged)

      val executor = BatteryAwareExecutor(provider, minimumLevel = 0.5)
      assertFalse(executor.canExecute())
      assertEquals("fallback", executor.execute({ "run" }, { "fallback" }))
      assertNull(executor.execute({ "run" }))
      flow.value = BatteryStatus(0.8, ChargingState.Charging)
      assertTrue(executor.canExecute())
      assertEquals("run", executor.execute({ "run" }))
      assertTrue(provider.waitForLevel(0.8, timeoutMs = 100L, checkIntervalMs = 10L))
    }

  @Test
  fun brightnessClampConvenienceMethodsAndRestorationMatchContract() =
    runTest {
      assertEquals(0f, clampBrightness(-0.5f))
      assertEquals(1f, clampBrightness(1.5f))
      assertEquals(0.42f, clampBrightness(0.42f))
      assertEquals(33, brightnessPercentage(0.333f))
      assertEquals(67, brightnessPercentage(0.666f))
      assertEquals(0.255f, brightnessFromPercentage(25.5), 0.001f)

      var level = 0.4f
      var auto = false
      var keepScreenOnState = false
      val provider =
        object : BrightnessProvider {
          override val capabilities =
            BrightnessCapabilities(true, canControlAuto = true, canKeepScreenOn = true, canReadSystemBrightness = true)

          override suspend fun getState() = BrightnessState(level, auto, level, keepScreenOnState)

          override suspend fun setBrightness(
            value: Float,
            options: BrightnessOptions,
          ) {
            level = clampBrightness(value)
            auto = false
          }

          override suspend fun setAutoBrightness(enabled: Boolean) {
            auto = enabled
          }

          override suspend fun setKeepScreenOn(keepOn: Boolean) {
            keepScreenOnState = keepOn
          }

          override suspend fun reset() {
            level = 0.5f
          }
        }

      provider.setMax()
      assertEquals(1f, provider.getBrightness())
      provider.increase(0.2f)
      assertEquals(1f, provider.getBrightness())
      provider.setMin()
      assertEquals(0f, provider.getBrightness())
      provider.decrease(0.2f)
      assertEquals(0f, provider.getBrightness())
      provider.setHalf()
      assertEquals(0.5f, provider.getBrightness())

      val result =
        provider.withBrightness(0.9f) {
          assertEquals(0.9f, provider.getBrightness())
          "done"
        }
      assertEquals("done", result)
      assertEquals(0.5f, provider.getBrightness())
      assertFalse(provider.isAutoBrightness())

      val controller = BrightnessController(provider)
      assertFailsWith<IllegalArgumentException> { controller.animateTo(Float.NaN) }
      controller.animateTo(0.8f, duration = 0)
      assertEquals(0.8f, provider.getBrightness(), 0.01f)
      controller.stop()
      assertFalse(controller.isAnimating)
    }

  @Test
  fun clipboardRichContentCapabilitiesChangeEventsAndFallbacksMatchContract() =
    runTest {
      val registry = Registry()
      assertFalse(registry.isTextInClipboard("abc"))
      assertFalse(registry.copyTextWithFallback("abc"))
      assertTrue(registry.copyTextWithFallback("abc") { it == "abc" })

      val clip = RichClipboard()
      registry.bond(Device.clipboard, clip)
      val events = mutableListOf<ClipboardChangeEvent>()
      val detach = clip.onChange { events.add(it) }

      clip.writeText("hello")
      assertTrue(clip.hasContent())
      assertTrue(registry.isTextInClipboard("hello"))
      assertFalse(registry.isTextInClipboard("other"))
      assertEquals(listOf("text/plain"), clip.getAvailableTypes())

      clip.writeHtml("<b>bold</b>")
      assertEquals("bold", clip.readText())
      assertEquals("<b>bold</b>", clip.readHtml())

      clip.writeImage("data:image/png;base64,AA==")
      assertEquals("data:image/png;base64,AA==", clip.readImage())

      clip.writeContent(
        ClipboardContent(text = "plain", html = "<p>plain</p>", url = "https://molecule.dev"),
        ClipboardWriteOptions(label = "Share", showConfirmation = true),
      )
      assertEquals("Share", clip.lastWriteOptions?.label)
      val onlyHtml = clip.readContent(ClipboardReadOptions(preferredTypes = listOf("text/html")))
      assertNull(onlyHtml.text)
      assertEquals("<p>plain</p>", onlyHtml.html)

      clip.clear()
      assertFalse(clip.hasContent())
      assertEquals(emptyList(), clip.getAvailableTypes())
      detach()
      clip.writeText("after-detach")
      assertEquals(5, events.size)
    }

  @Test
  fun filesystemHelpersAndFilePartitioningMatchContract() =
    runTest {
      assertEquals("0 B", formatFileSize(0.0))
      assertEquals("0 B", formatFileSize(-5.0))
      assertEquals("0 B", formatFileSize(Double.NaN))
      assertEquals("512 B", formatFileSize(512.0))
      assertEquals("1.5 KB", formatFileSize(1536.0))
      assertEquals("2.0 MB", formatFileSize(2.0 * 1024 * 1024))
      assertEquals("application/javascript", fileMimeType("app.js"))
      assertEquals("application/gzip", fileMimeType("archive.GZ"))
      assertEquals("application/octet-stream", fileMimeType("README"))
      assertEquals("/", joinPath())
      assertEquals("/a/b", joinPath("/a/", "/b/"))
      assertEquals("/", fileDirname("file.txt"))
      assertEquals("a/b", fileDirname("a/b/file.txt"))
      assertEquals(".gitignore", fileBasename(".gitignore"))
      assertEquals("gitignore", fileExtension(".gitignore"))

      val withMime = PickedFile("a.txt", 10, "text/plain") { ByteArray(10) }
      val noMime = PickedFile("b.bin", 10, "") { ByteArray(10) }
      val tooBig = PickedFile("c.txt", 500, "text/plain") { ByteArray(500) }
      val secondValid = PickedFile("d.txt", 5, "text/plain") { ByteArray(5) }

      val starAny = FilePickerOptions(accept = "*", multiple = true)
      assertEquals(2, starAny.partition(listOf(withMime, noMime)).accepted.size)

      val mimeAny = FilePickerOptions(accept = "*/*", multiple = false, maxSize = 100)
      val part = mimeAny.partition(listOf(withMime, noMime, tooBig, secondValid))
      assertEquals(listOf("a.txt"), part.accepted.map { it.name })
      assertEquals(listOf("b.bin", "c.txt"), part.rejected.map { it.name })
    }

  @Test
  fun geolocationRadiansErrorsDistanceAndPermissionFallbackMatchContract() =
    runTest {
      assertEquals(0.0, toRadians(0.0), 1e-9)
      assertEquals(PI / 2.0, toRadians(90.0), 1e-9)
      assertEquals(-PI / 2.0, toRadians(-90.0), 1e-9)
      assertEquals(0.0, haversineDistance(GeoPoint(37.7749, -122.4194), GeoPoint(37.7749, -122.4194)), 1e-6)

      val err = PositionException(LocationFailure.Timeout, "Timed out waiting for fix")
      assertEquals(LocationFailure.Timeout, err.code)
      assertEquals("Timed out waiting for fix", err.message)

      var cleared = ""
      val provider =
        object : GeolocationProvider {
          override suspend fun checkPermission() = LocationPermission.Prompt

          override fun watchPosition(
            onSuccess: (Position) -> Unit,
            onError: (PositionException) -> Unit,
            options: PositionOptions,
          ): String {
            onError(PositionException(LocationFailure.Timeout, "timeout"))
            return "w-1"
          }

          override fun clearWatch(id: String) {
            cleared = id
          }
        }
      assertEquals(LocationPermission.Prompt, provider.requestPermission())
      assertEquals("w-1", cleared)

      val decoded =
        decodePosition("""{"latitude":10.5,"longitude":20.5,"accuracy":5.0,"timestamp":1234,"altitude":100.0,"heading":45.0,"speed":2.5}""")
      assertEquals(10.5, decoded.point.latitude)
      assertEquals(100.0, decoded.altitude)
      assertFailsWith<IllegalArgumentException> { Position(GeoPoint(0.0, 0.0), -1.0, 0L) }
    }

  @Test
  fun hapticsPresetsCapabilitiesZeroDurationAndRegistrySafetyMatchContract() {
    val registry = Registry()
    assertFalse(registry.isHapticsSupported())
    val played = mutableListOf<List<Haptic>>()
    val provider =
      object : HapticsProvider {
        override val supported = true

        override fun playPattern(pattern: List<Haptic>) {
          played.add(pattern)
        }
      }
    registry.bond(NativeServices.haptics, provider)
    assertTrue(registry.isHapticsSupported())
    assertTrue(provider.capabilities.customPatterns)

    provider.vibrate()
    assertEquals(300L, played.last().single().durationMillis)
    provider.vibrate(0L)
    assertEquals(emptyList(), vibrationTimings(played.last()))

    for (preset in listOf(
      HapticPatterns.doubleTap,
      HapticPatterns.tripleTap,
      HapticPatterns.success,
      HapticPatterns.error,
      HapticPatterns.warning,
      HapticPatterns.heartbeat,
    )) {
      provider.playPattern(preset)
      assertTrue(vibrationTimings(preset).isNotEmpty())
    }
    assertEquals(listOf(12L, 100L, 12L), vibrationTimings(HapticPatterns.doubleTap))
    assertEquals(listOf(22L, 200L, 22L), vibrationTimings(HapticPatterns.warning))
  }

  @Test
  fun lifecycleFullEventsDestroyAndDefaultNetworkMatchContract() =
    runTest {
      val registry = Registry()
      val lifecycle =
        AppLifecycle(
          registry,
          this,
          AppState.Active,
          LaunchInfo(
            coldStart = true,
            url = "app://home",
            extras =
              mapOf("k" to "v"),
          ),
        )
      assertEquals(ConnectionType.Unknown, lifecycle.networkOrDefault().connectionType)
      assertTrue(lifecycle.networkOrDefault().connected)

      val urls = mutableListOf<String>()
      var memoryWarnings = 0
      var terminates = 0
      var closedCallbacks = 0
      val unsubUrl = lifecycle.onUrlOpen { urls.add(it) }
      val unsubMem = lifecycle.onMemoryWarning { memoryWarnings++ }
      val unsubTerm = lifecycle.onTerminate { terminates++ }
      lifecycle.onClose { closedCallbacks++ }

      lifecycle.openUrl("app://item/1")
      unsubUrl()
      lifecycle.openUrl("app://item/2")
      lifecycle.warnMemory()
      unsubMem()
      lifecycle.warnMemory()
      lifecycle.terminate()
      unsubTerm()
      lifecycle.terminate()

      assertEquals(listOf("app://item/1"), urls)
      assertEquals(1, memoryWarnings)
      assertEquals(1, terminates)

      lifecycle.destroy()
      lifecycle.openUrl("app://ignored")
      lifecycle.onClose { closedCallbacks++ }
      assertEquals(2, closedCallbacks)
      assertFailsWith<IllegalStateException> { lifecycle.observeDevices() }
    }

  @Test
  fun networkUtilitiesCapabilitiesChangeEventsAndOfflineClientMatchContract() =
    runTest {
      val flow = MutableStateFlow(NetworkStatus(true, ConnectionType.Wifi, metered = false, saveData = false))
      val provider =
        object : NetworkProvider {
          override val status: NetworkStatus get() = flow.value
          override val readings = flow
          override val capabilities =
            NetworkCapabilities(
              supported = true,
              canDetectConnectionType = true,
              canDetectCellularGeneration = true,
              canEstimateSpeed = true,
              canDetectMetered = true,
            )
        }

      assertEquals("Wi-Fi", connectionTypeName(ConnectionType.Wifi))
      assertEquals("Cellular", connectionTypeName(ConnectionType.Cellular))
      assertEquals("No connection", connectionTypeName(ConnectionType.None))
      assertTrue(isSuitableForLargeDownload(NetworkStatus(true, ConnectionType.Wifi, metered = false, saveData = false)))
      assertFalse(isSuitableForLargeDownload(NetworkStatus(false, ConnectionType.Wifi)))
      assertFalse(isSuitableForLargeDownload(NetworkStatus(true, ConnectionType.Cellular, metered = false)))
      assertFalse(isSuitableForLargeDownload(NetworkStatus(true, ConnectionType.Wifi, metered = true)))
      assertFalse(isSuitableForLargeDownload(NetworkStatus(true, ConnectionType.Wifi, saveData = true)))

      val events = mutableListOf<NetworkChangeEvent>()
      val job = launch { provider.networkChanges.take(2).toList(events) }
      testScheduler.runCurrent()
      flow.value = NetworkStatus(true, ConnectionType.Cellular, cellularGeneration = CellularGeneration.G5, rttMs = 40)
      testScheduler.runCurrent()
      flow.value = NetworkStatus(false, ConnectionType.None)
      testScheduler.runCurrent()
      job.join()
      assertFalse(events[0].connectivityChanged)
      assertTrue(events[0].connectionTypeChanged)
      assertTrue(events[1].connectivityChanged)

      var offlineCalls = 0
      var reconnectCalls = 0
      val client =
        NetworkAwareClient<String, String>(
          provider = provider,
          execute = { "ok:$it" },
          onOffline = { offlineCalls++ },
          onReconnect = { reconnectCalls++ },
        )
      assertFailsWith<IllegalStateException> { client.request("a") }
      assertEquals(1, offlineCalls)
      val results = mutableListOf<String>()
      client.enqueueOffline("queued-1") { r -> results.add(r.getOrThrow()) }
      assertEquals(1, client.queuedCount())

      flow.value = NetworkStatus(true, ConnectionType.Ethernet)
      assertTrue(provider.checkConnectivity())
      assertEquals("ran", provider.whenOnline(timeoutMs = 100L) { "ran" })
      client.flushQueued()
      assertEquals(listOf("ok:queued-1"), results)
      assertEquals(1, reconnectCalls)
    }

  @Test
  fun screenOrientationConvenienceLocksNonCancellableRestoreAndSizesMatchContract() =
    runTest {
      var locked: ScreenLock? = null
      var currentType = ScreenLock.LandscapePrimary
      val provider =
        object : ScreenOrientationProvider {
          override val position get() = ScreenPosition(currentType, if (currentType.isPortrait) 0 else 90, locked)
          override val dimensions get() = ScreenSize(1280, 720, 2.0)
          override val capabilities get() = OrientationSupport(true, ScreenLock.entries.toSet(), true)

          override suspend fun lock(type: ScreenLock) {
            locked = type
          }

          override suspend fun unlock() {
            locked = null
          }

          override fun onChange(listener: (ScreenPosition, ScreenPosition) -> Unit): () -> Unit = {}
        }

      assertTrue(provider.dimensions.isLandscape)
      assertFalse(provider.dimensions.isPortrait)
      assertTrue(ScreenSize(500, 500, 1.0).isPortrait)
      assertFalse(ScreenLock.Portrait.matches(ScreenLock.LandscapePrimary))
      assertTrue(ScreenLock.Portrait.matches(ScreenLock.PortraitSecondary))
      assertFailsWith<IllegalArgumentException> { ScreenLock.Any.angle() }

      provider.lockCurrent()
      assertEquals(ScreenLock.Landscape, locked)
      provider.lockPortrait()
      assertEquals(ScreenLock.Portrait, locked)
      provider.lockLandscape()
      assertEquals(ScreenLock.Landscape, locked)

      assertFailsWith<CancellationException> {
        provider.withOrientation(ScreenLock.PortraitPrimary) {
          assertEquals(ScreenLock.PortraitPrimary, locked)
          throw CancellationException("cancel")
        }
      }
      assertEquals(ScreenLock.Landscape, locked)
    }

  @Test
  fun shareProviderUnbondedSafetyValidationMimeTypesAndSocialUrlsMatchContract() =
    runTest {
      val registry = Registry()
      assertFalse(registry.canShare())
      assertFalse(registry.canShareContent(ShareOptions(text = "hi")))

      val provider =
        NativeShare(
          capabilities =
            ShareCapabilities(
              supported = true,
              fileSharing = true,
              multipleFiles = false,
              supportedMimeTypes = setOf("text/plain"),
            ),
        ) { options, attachments ->
          if (options.text == "boom") error("host failed")
          ShareResult(completed = true, activityType = "mail:${attachments.size}")
        }
      registry.bond(shareKey, provider)
      assertTrue(registry.canShare())
      assertTrue(registry.canShareContent(ShareOptions(text = "ok")))
      assertFalse(provider.canShareContent(ShareOptions(url = "https://user:pass@example.test")))
      val f1 = PickedFile("notes.txt", 2, "text/plain") { byteArrayOf(1, 2) }
      val f2 = PickedFile("other.txt", 2, "text/plain") { byteArrayOf(3, 4) }
      val badMime = PickedFile("pic.png", 2, "image/png") { byteArrayOf(1, 2) }
      val badName = PickedFile("../secret.txt", 2, "text/plain") { byteArrayOf(1, 2) }
      assertTrue(provider.canShareContent(ShareOptions(files = listOf(f1))))
      assertFalse(provider.canShareContent(ShareOptions(files = listOf(f1, f2))))
      assertFalse(provider.canShareContent(ShareOptions(files = listOf(badMime))))
      assertFalse(provider.canShareContent(ShareOptions(files = listOf(badName))))

      assertEquals("mail:1", provider.shareFiles(listOf(f1)).activityType)
      assertEquals("share.failed", provider.shareText("boom").error)
      assertEquals("image/jpeg", mimeType("PHOTO.JPG"))
      assertEquals("application/pdf", mimeType("dir/doc.pdf"))
      assertEquals("application/octet-stream", mimeType("noext"))
      assertTrue(SocialUrls.twitter("hello", "https://molecule.dev").contains("text=hello"))
      assertTrue(SocialUrls.facebook("https://molecule.dev").contains("facebook.com"))
      assertTrue(SocialUrls.linkedin("https://molecule.dev").contains("linkedin.com"))
      assertTrue(SocialUrls.email("Subj", "Body").startsWith("mailto:?"))
    }
}
