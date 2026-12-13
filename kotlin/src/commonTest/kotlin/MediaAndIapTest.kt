@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Instant

class MediaAndIapTest {
  @Test
  fun imageCropProviderBondAndConfigResolutionMatchContract() {
    val reg = Registry()
    assertFailsWith<IllegalStateException> { reg.requireImageCropProvider() }

    val provider = createCropperJsProvider(CropperjsConfig(guides = false, background = false, viewMode = 2))
    assertEquals("cropperjs", provider.name)
    reg.bond(imageCropKey, provider)
    assertEquals("cropperjs", reg.requireImageCropProvider().name)

    // Per-cropper guides overrides provider config; null falls back to provider config.
    val inherited = resolveCropperjsOptions(CropperOptions(src = "a.jpg"), CropperjsConfig(guides = false, viewMode = 2))
    assertFalse(inherited.guides)
    assertEquals(2, inherited.viewMode)
    val overridden = resolveCropperjsOptions(CropperOptions(src = "a.jpg", guides = true), CropperjsConfig(guides = false))
    assertTrue(overridden.guides)

    assertFailsWith<IllegalArgumentException> { CropperjsConfig(viewMode = 4) }
  }

  @Test
  fun imageCropBoxMathAspectLockZoomRotateFlipClampAndExportMatchContract() {
    val provider = CropperJsImageCropProvider(CropperjsConfig(viewMode = 1))
    val cropper =
      provider.createCropper(
        CropperOptions(
          src = "https://cdn.example.com/photo.jpg",
          imageWidth = 1000.0,
          imageHeight = 500.0,
          aspectRatio = 16.0 / 9.0,
          minWidth = 160.0,
          minHeight = 90.0,
          maxWidth = 640.0,
          maxHeight = 360.0,
          circular = true,
        ),
      )

    val initial = cropper.getCropData()
    assertEquals(16.0 / 9.0, initial.width / initial.height, 1e-6)
    assertTrue(initial.x >= 0.0 && initial.y >= 0.0)
    assertTrue(initial.x + initial.width <= 1000.0 + 1e-6)
    assertTrue(initial.y + initial.height <= 500.0 + 1e-6)

    // Clamping preserves aspect ratio and keeps crop inside image bounds.
    cropper.setCropData(CropData(x = 900.0, y = 450.0, width = 800.0, height = 200.0))
    val clamped = cropper.getCropData()
    assertEquals(16.0 / 9.0, clamped.width / clamped.height, 1e-6)
    assertTrue(clamped.x + clamped.width <= 1000.0 + 1e-6)
    assertTrue(clamped.y + clamped.height <= 500.0 + 1e-6)

    // Minimum size enforcement.
    cropper.setCropData(CropData(x = 10.0, y = 10.0, width = 40.0, height = 20.0))
    val enforcedMin = cropper.getCropData()
    assertEquals(160.0, enforcedMin.width, 1e-6)
    assertEquals(90.0, enforcedMin.height, 1e-6)

    // Rotate wraps cleanly, flip toggles scale signs, zoom updates box around center.
    cropper.reset()
    val beforeZoom = cropper.getCropData()
    cropper.zoom(0.5)
    assertEquals(1.5, cropper.getZoom(), 1e-6)
    val zoomedIn = cropper.getCropData()
    assertTrue(zoomedIn.width < beforeZoom.width)
    assertEquals(16.0 / 9.0, zoomedIn.width / zoomedIn.height, 1e-6)

    cropper.rotate(90.0)
    cropper.rotate(-180.0)
    assertEquals(270.0, cropper.getCropData().rotate, 1e-6)
    cropper.flipHorizontal()
    cropper.flipVertical()
    assertEquals(-1.0, cropper.getCropData().scaleX, 1e-6)
    assertEquals(-1.0, cropper.getCropData().scaleY, 1e-6)

    // Output export enforces maxWidth/maxHeight while respecting fillColor and clamped quality.
    val spec = cropper.getCroppedSpec(CropOutputOptions(width = 1280, fillColor = "#ffffff", quality = 1.5))
    assertEquals(640, spec.outputWidth)
    assertEquals(360, spec.outputHeight)
    assertEquals("#ffffff", spec.fillColor)
    assertEquals(1.0, spec.quality, 1e-6)
    assertTrue(spec.circular)

    cropper.reset()
    assertEquals(initial, cropper.getCropData())
    assertEquals(1.0, cropper.getZoom(), 1e-6)

    // viewMode = 0 allows coordinates outside bounds.
    val unconstrained =
      CropperJsImageCropProvider(
        CropperjsConfig(viewMode = 0),
      ).createCropper(CropperOptions(src = "b.jpg", imageWidth = 200.0, imageHeight = 200.0))
    unconstrained.setCropData(CropData(x = -20.0, y = -10.0, width = 250.0, height = 250.0))
    assertEquals(-20.0, unconstrained.getCropData().x, 1e-6)

    // Destroy guards subsequent operations.
    cropper.destroy()
    assertTrue(cropper.isDestroyed())
    assertFailsWith<IllegalStateException> { cropper.getCropData() }
    assertFailsWith<IllegalStateException> { cropper.getCroppedSpec() }
  }

  @Test
  fun videoUtilitiesAndNativeVideoProviderMatchContract() =
    runTest {
      assertEquals("0:00", formatTime(-5.0))
      assertEquals("0:00", formatTime(Double.NaN))
      assertEquals("3:07", formatTime(187.4))
      assertEquals("1:02:05", formatTime(3725.0))
      assertEquals(3725.0, parseTime("1:02:05"), 1e-6)
      assertEquals(187.0, parseTime("3:07"), 1e-6)
      assertEquals(42.0, parseTime("42"), 1e-6)
      assertEquals(0.0, parseTime("invalid"), 1e-6)

      assertEquals("video/mp4", getVideoType("https://cdn.test/clip.mp4?token=1"))
      assertEquals("video/webm", getVideoType("clip.webm"))
      assertEquals("video/ogg", getVideoType("clip.ogv"))
      assertEquals("application/x-mpegURL", getVideoType("https://cdn.test/master.m3u8?exp=9"))
      assertEquals("application/dash+xml", getVideoType("manifest.mpd"))
      assertNull(getVideoType("https://cdn.test/stream"))

      val reg = Registry()
      assertFailsWith<IllegalStateException> { reg.requireVideoProvider() }
      val autoBonded = reg.videoProvider()
      assertEquals("native", autoBonded.getName())
      assertFalse(autoBonded.supportsHls())
      assertFalse(autoBonded.supportsDash())
      assertEquals("native", reg.requireVideoProvider().getName())

      val sources =
        listOf(
          VideoSource("https://cdn.test/720.mp4", "video/mp4", label = "720p", bitrate = 2500),
          VideoSource("https://cdn.test/1080.mp4", "video/mp4", label = "1080p", bitrate = 5000),
        )
      val tracks =
        listOf(
          VideoTextTrack(VideoTextTrackKind.Captions, "English", "en", "en.vtt", default = true),
          VideoTextTrack(VideoTextTrackKind.Subtitles, "Spanish", "es", "es.vtt"),
        )
      val player =
        autoBonded.createPlayer(VideoOptions(sources = sources, tracks = tracks, aspectRatio = "16:9"))
          as NativeVideoPlayerInstance

      val events = mutableListOf<VideoPlayerEvent>()
      val unsubPlay = player.on(VideoPlayerEvent.Play) { events.add(VideoPlayerEvent.Play) }
      player.on(VideoPlayerEvent.QualityChange) { events.add(VideoPlayerEvent.QualityChange) }
      player.on(VideoPlayerEvent.Ended) { events.add(VideoPlayerEvent.Ended) }

      player.updateMediaMetadata(duration = 120.0)
      assertEquals(120.0, player.getDuration(), 1e-6)
      assertEquals(16.0 / 9.0, player.getState().aspectRatio!!, 1e-6)

      player.play()
      assertTrue(player.getState().playing)
      player.seek(35.0)
      assertEquals(35.0, player.getCurrentTime(), 1e-6)
      player.seekForward()
      assertEquals(45.0, player.getCurrentTime(), 1e-6)
      player.seekBackward(15.0)
      assertEquals(30.0, player.getCurrentTime(), 1e-6)

      // Quality change preserves currentTime and playing state.
      player.setQualityById("1080p")
      assertEquals("1080p", player.getQuality()?.label)
      assertEquals(30.0, player.getCurrentTime(), 1e-6)
      assertTrue(player.getState().playing)

      // Volume clamping, mute, rate, captions, fullscreen, PiP.
      player.setVolume(1.8)
      assertEquals(1.0, player.getVolume(), 1e-6)
      player.setVolume(-0.2)
      assertEquals(0.0, player.getVolume(), 1e-6)
      player.toggleMute()
      assertTrue(player.isMuted())
      player.setPlaybackRate(1.5)
      assertEquals(1.5, player.getPlaybackRate(), 1e-6)
      assertEquals("en", player.getActiveTextTrack()?.language)
      player.setTextTrack("es")
      assertEquals("es", player.getActiveTextTrack()?.language)
      player.setTextTrack(null)
      assertNull(player.getActiveTextTrack())

      player.enterFullscreen()
      assertTrue(player.isFullscreen())
      player.toggleFullscreen()
      assertFalse(player.isFullscreen())
      player.enterPip()
      assertTrue(player.isPip())
      player.exitPip()
      assertFalse(player.isPip())

      player.advanceTime(120.0)
      assertTrue(player.getState().ended)
      assertFalse(player.getState().playing)
      assertTrue(VideoPlayerEvent.Play in events)
      assertTrue(VideoPlayerEvent.QualityChange in events)
      assertTrue(VideoPlayerEvent.Ended in events)

      unsubPlay()
      player.stop()
      assertEquals(0.0, player.getCurrentTime(), 1e-6)
      player.destroy()
    }

  @Test
  fun expoVideoProviderHandlesGenerationsFallbackBufferingGuardAndSurfacePip() =
    runTest {
      val iosProvider = ExpoVideoProvider(NativePlatform.Ios)
      assertEquals("expo-video", iosProvider.getName())
      assertTrue(iosProvider.supportsHls())
      assertFalse(iosProvider.supportsDash())
      assertEquals(listOf("video/mp4", "application/x-mpegurl"), iosProvider.getSupportedFormats())

      val androidProvider = ExpoVideoProvider(NativePlatform.Android)
      assertTrue(androidProvider.supportsDash())
      assertTrue("application/dash+xml" in androidProvider.getSupportedFormats())

      val player =
        iosProvider.createPlayer(
          VideoOptions(
            sources =
              listOf(
                VideoSource("https://cdn.test/primary.m3u8", "application/x-mpegurl"),
                VideoSource("https://cdn.test/fallback.mp4", "video/mp4"),
              ),
            poster = "https://cdn.test/poster.jpg",
            autoplay = true,
          ),
        )

      val errors = mutableListOf<Any?>()
      var loadedDataCalls = 0
      player.on(VideoPlayerEvent.Error) { errors.add(it) }
      player.on(VideoPlayerEvent.LoadedData) { loadedDataCalls++ }

      // Buffering guard ignores native playingChange(false) while playRequested && waiting.
      player.setWaiting(true)
      player.notifyNativePlayingChange(false)
      assertTrue(player.getState().playing)

      // Stale generation event is ignored.
      val gen1 = player.currentGeneration()
      player.notifySourceFailure("Primary CDN down", gen1)
      assertEquals("https://cdn.test/fallback.mp4", player.getSource()?.src)
      assertTrue(errors.isEmpty())
      player.notifyFirstFrameRender(gen1) // stale generation
      assertEquals(0, loadedDataCalls)
      assertEquals("https://cdn.test/poster.jpg", player.activePoster())

      // Current generation first frame clears poster and emits LoadedData.
      player.notifyFirstFrameRender(player.currentGeneration())
      assertEquals(1, loadedDataCalls)
      assertNull(player.activePoster())

      // Surface must be mounted before PiP transitions.
      assertFailsWith<IllegalStateException> { player.enterPip() }
      player.setSurfaceMounted(true)
      player.enterPip()
      assertTrue(player.isPip())
      player.exitPip()
      assertFalse(player.isPip())

      // Final source failure emits Error.
      player.notifySourceFailure("Fallback failed")
      assertEquals(1, errors.size)
      assertEquals("Fallback failed", player.getState().errorMessage)
      player.destroy()
      player.destroy() // idempotent
    }

  @Test
  fun hlsVideoProviderParsesManifestSelectsAdaptiveBitrateAndSwitchesLevels() {
    val masterPlaylist =
      """
      #EXTM3U
      #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="subs/en.vtt"
      #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French",LANGUAGE="fr",DEFAULT=NO,URI="subs/fr.vtt"
      #EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
      360p/index.m3u8
      #EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
      720p/index.m3u8
      #EXT-X-STREAM-INF:BANDWIDTH=5600000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
      1080p/index.m3u8
      """.trimIndent()

    val parsed = parseHlsMasterPlaylist(masterPlaylist, baseUrl = "https://stream.example.com/v1/master.m3u8")
    assertEquals(3, parsed.variants.size)
    assertEquals("https://stream.example.com/v1/720p/index.m3u8", parsed.variants[1].uri)
    assertEquals(720, parsed.variants[1].height)
    assertEquals(2, parsed.subtitleTracks.size)
    assertEquals("https://stream.example.com/v1/subs/en.vtt", parsed.subtitleTracks[0].src)

    val provider = HlsVideoProvider(manifestLoader = { masterPlaylist })
    assertEquals("hls.js", provider.getName())
    assertTrue(provider.supportsHls())
    assertFalse(provider.supportsDash())

    val player =
      provider.createPlayer(
        VideoOptions(
          sources =
            listOf(
              VideoSource("https://stream.example.com/v1/master.m3u8"),
              VideoSource("https://stream.example.com/v1/fallback.mp4", "video/mp4"),
            ),
        ),
      )

    assertTrue(player.isHlsAttached())
    assertEquals("https://stream.example.com/v1/master.m3u8", player.getSource()?.src)
    val levels = player.getQualityLevels()
    assertEquals(4, levels.size)
    assertEquals(AUTO_VIDEO_QUALITY, levels[0])
    assertEquals("360p", levels[1].label)
    assertEquals("720p", levels[2].label)
    assertEquals("1080p", levels[3].label)
    assertEquals(AUTO_VIDEO_QUALITY, player.getQuality())
    assertEquals("en", player.getActiveTextTrack()?.language)

    // Adaptive bitrate selection picks highest fitting within 85% safety budget.
    val chosenLow = player.adaptToBandwidth(1200)
    assertEquals("360p", chosenLow?.label)
    val chosenMid = player.adaptToBandwidth(3600)
    assertEquals("720p", chosenMid?.label)
    val chosenHigh = player.adaptToBandwidth(8000)
    assertEquals("1080p", chosenHigh?.label)

    // Manual lock overrides ABR; returning to "auto" re-enables AUTO_VIDEO_QUALITY.
    player.setQualityById("720p")
    assertEquals("720p", player.getQuality()?.label)
    assertEquals("720p", player.adaptToBandwidth(8000)?.label)
    player.setQualityById("auto")
    assertEquals(AUTO_VIDEO_QUALITY, player.getQuality())

    // Loading a pure MP4 detaches HLS cleanly.
    player.load(listOf(VideoSource("https://cdn.example.com/plain.mp4", "video/mp4", label = "MP4")))
    assertFalse(player.isHlsAttached())
    assertEquals("MP4", player.getQuality()?.label)
    player.destroy()
  }

  @Test
  fun iapCoreNoopAndErrorUtilitiesMatchContract() =
    runTest {
      assertEquals("Network error.", getIapErrorMessage(IapError("E_NETWORK", "raw")))
      assertEquals(
        "Localized net",
        getIapErrorMessage(IapError("E_NETWORK", "raw")) { k, _ ->
          if (k ==
            "iap.error.E_NETWORK"
          ) {
            "Localized net"
          } else {
            ""
          }
        },
      )
      assertEquals("Custom store error", getIapErrorMessage(IapError("CUSTOM_42", "Custom store error")))
      assertEquals("Plain failure", getIapErrorMessage("Plain failure"))
      assertEquals("An unknown error occurred.", getIapErrorMessage(null))

      assertEquals(IapSubscriptionPeriod.Weekly, parseIapSubscriptionPeriod("P1W"))
      assertEquals(IapSubscriptionPeriod.Monthly, parseIapSubscriptionPeriod("P1M"))
      assertEquals(IapSubscriptionPeriod.Yearly, parseIapSubscriptionPeriod("P1Y"))
      assertNull(parseIapSubscriptionPeriod("P7D"))

      val reg = Registry()
      val noop = reg.iapProvider()
      assertEquals(IapPlatform.Web, noop.getPlatform())
      assertFalse(noop.isAvailable())
      noop.register(listOf(IapProductDefinition("sku_pro", "pro", IapProductType.Subscription)))
      assertEquals(1, noop.getAll().size)
      assertNotNull(noop.get("sku_pro"))
      assertNotNull(noop.get("pro"))
      assertFalse(noop.canPurchase("pro"))
      val order = noop.order("pro")
      assertFalse(order.success)
      assertEquals("E_NOT_AVAILABLE", order.error?.code)
      assertFalse(noop.verify(noop.get("pro")!!, "https://api.test/verify").valid)
      assertTrue(noop.restore().isEmpty())
    }

  @Test
  fun revenueCatIapProviderHandlesOfferingsPurchaseCancelRestoreExpirationAndSandbox() =
    runTest {
      var now = Instant.parse("2026-12-12T12:00:00Z")
      var configuredKey: String? = null
      var configuredUser: String? = null
      var nextPurchaseFailure: Exception? = null
      var managedNative = false
      var openedManagementUrl: String? = null
      var customerListener: ((RevenueCatCustomerInfo) -> Unit)? = null

      val proMonthlyProduct =
        RevenueCatStoreProduct(
          identifier = "pro_monthly",
          title = "Pro Monthly",
          description = "All pro features",
          price = 9.99,
          priceString = "$9.99",
          currencyCode = "USD",
          subscriptionPeriod = "P1M",
          introPrice = RevenueCatIntroPrice(priceString = "Free", periodNumberOfUnits = 7, periodUnit = "DAY"),
        )
      val lifetimeProduct =
        RevenueCatStoreProduct(
          identifier = "pro_lifetime",
          title = "Pro Lifetime",
          description = "One-time unlock",
          price = 99.0,
          priceString = "$99.00",
          currencyCode = "USD",
        )
      val defaultOffering =
        RevenueCatOffering(
          identifier = "default",
          serverDescription = "Primary Paywall",
          availablePackages =
            listOf(
              RevenueCatPackage("\$rc_monthly", RevenueCatPackageType.Monthly, proMonthlyProduct, "default"),
              RevenueCatPackage("\$rc_lifetime", RevenueCatPackageType.Lifetime, lifetimeProduct, "default"),
            ),
        )

      var currentCustomerInfo = RevenueCatCustomerInfo(managementUrl = "https://apps.apple.com/account/subscriptions")

      val fakePlugin =
        object : RevenueCatPurchasesPlugin {
          override suspend fun configure(
            apiKey: String,
            appUserId: String?,
          ) {
            configuredKey = apiKey
            configuredUser = appUserId
          }

          override suspend fun logIn(appUserId: String): RevenueCatCustomerInfo = currentCustomerInfo.copy(originalAppUserId = appUserId)

          override suspend fun logOut(): RevenueCatCustomerInfo = RevenueCatCustomerInfo(originalAppUserId = "anon")

          override suspend fun getProducts(productIdentifiers: List<String>): List<RevenueCatStoreProduct> =
            listOf(proMonthlyProduct, lifetimeProduct).filter { it.identifier in productIdentifiers }

          override suspend fun getOfferings(): RevenueCatOfferings =
            RevenueCatOfferings(current = defaultOffering, all = mapOf("default" to defaultOffering))

          override suspend fun purchaseStoreProduct(product: RevenueCatStoreProduct): RevenueCatPurchaseResponse {
            nextPurchaseFailure?.let {
              nextPurchaseFailure = null
              throw it
            }
            val ent =
              RevenueCatEntitlementInfo(
                identifier = "pro",
                productIdentifier = product.identifier,
                isActive = true,
                latestPurchaseDate = "2026-12-12T12:00:00Z",
                expirationDate = if (product.identifier == "pro_monthly") "2027-01-12T12:00:00Z" else null,
                isSandbox = true,
              )
            currentCustomerInfo =
              RevenueCatCustomerInfo(
                activeSubscriptions = if (product.identifier == "pro_monthly") listOf("pro_monthly") else emptyList(),
                allPurchasedProductIdentifiers = listOf(product.identifier),
                activeEntitlements = mapOf("pro" to ent),
                allEntitlements = mapOf("pro" to ent),
                managementUrl = "https://apps.apple.com/account/subscriptions",
              )
            return RevenueCatPurchaseResponse(
              customerInfo = currentCustomerInfo,
              productIdentifier = product.identifier,
              transactionIdentifier = "tx-sandbox-1",
              purchaseDate = "2026-12-12T12:00:00Z",
              isSandbox = true,
            )
          }

          override suspend fun restorePurchases(): RevenueCatCustomerInfo = currentCustomerInfo

          override suspend fun getCustomerInfo(): RevenueCatCustomerInfo = currentCustomerInfo

          override suspend fun showManageSubscriptions(): Boolean = managedNative

          override fun addCustomerInfoUpdateListener(listener: (RevenueCatCustomerInfo) -> Unit): String {
            customerListener = listener
            return "listener-1"
          }
        }

      var verifiedPayload: JsonObject? = null
      val provider =
        createRevenueCatIapProvider(
          RevenueCatIapConfig(
            iosApiKey = "appl_key_123",
            androidApiKey = "goog_key_456",
            appUserId = "user-42",
            platform = IapPlatform.Ios,
            plugin = fakePlugin,
            verifier = { _, payload ->
              verifiedPayload = payload
              IapVerificationHttpResponse(
                ok = true,
                body =
                  buildJsonObject {
                    put("valid", true)
                    put("isActive", true)
                    put("plan", "pro")
                    put("isSandbox", true)
                    put("expirationTime", "2027-01-12T12:00:00Z")
                  },
              )
            },
            openUrl = { openedManagementUrl = it },
            clock = { now },
          ),
        )

      assertTrue(provider.isAvailable())
      assertEquals(IapPlatform.Ios, provider.getPlatform())

      val reg = Registry()
      reg.bond(iapKey, provider)
      assertEquals(provider, reg.iapProvider())

      var readyCount = 0
      provider.on(IapEvent.Ready) { readyCount++ }
      provider.initialize()
      provider.initialize() // idempotent
      assertEquals(1, readyCount)
      assertEquals("appl_key_123", configuredKey)
      assertEquals("user-42", configuredUser)

      provider.register(
        listOf(
          IapProductDefinition("pro_monthly", "pro", IapProductType.Subscription),
          IapProductDefinition("pro_lifetime", "lifetime", IapProductType.NonConsumable),
        ),
      )

      // Order before refresh fails with PRODUCT_NOT_FOUND.
      val missingRes = provider.order("pro")
      assertFalse(missingRes.success)
      assertEquals("PRODUCT_NOT_FOUND", missingRes.error?.code)

      provider.refresh()
      val pro = provider.get("pro")!!
      assertTrue(pro.canPurchase)
      assertEquals(9_990_000L, pro.priceMicros)
      assertEquals(IapSubscriptionPeriod.Monthly, pro.subscriptionPeriod)
      assertEquals("Free", pro.introPrice)
      assertEquals(7, pro.trialPeriodDays)

      // Offerings lookup & helper properties.
      val offerings = provider.getOfferings()
      assertEquals(
        "pro_monthly",
        offerings.current
          ?.monthly
          ?.storeProduct
          ?.identifier,
      )
      assertEquals(
        "pro_lifetime",
        offerings.current
          ?.lifetime
          ?.storeProduct
          ?.identifier,
      )

      // User cancellation emits Cancelled (NOT Error).
      var cancelledEvents = 0
      var errorEvents = 0
      provider.whenProduct("pro").cancelled { cancelledEvents++ }
      provider.whenProduct("pro").error { errorEvents++ }
      nextPurchaseFailure = RevenueCatPurchaseException("1", "User cancelled", userCancelled = true)
      val cancelRes = provider.order("pro")
      assertFalse(cancelRes.success)
      assertEquals("CANCELLED", cancelRes.error?.code)
      assertEquals(1, cancelledEvents)
      assertEquals(0, errorEvents)

      // Store failure resets product to Valid and emits Error.
      nextPurchaseFailure = RevenueCatPurchaseException("STORE_PROBLEM", "Billing unavailable", userCancelled = false)
      val failRes = provider.order("pro")
      assertFalse(failRes.success)
      assertEquals("STORE_PROBLEM", failRes.error?.code)
      assertEquals(IapProductState.Valid, provider.get("pro")?.state)
      assertEquals(1, errorEvents)

      // Successful sandbox package purchase.
      var approvedEvents = 0
      var finishedEvents = 0
      provider.whenProduct("pro").approved { approvedEvents++ }
      provider.whenProduct("pro").finished { finishedEvents++ }
      val buyRes = provider.purchasePackage(offerings.current!!.monthly!!)
      assertTrue(buyRes.success)
      assertEquals("tx-sandbox-1", buyRes.transaction?.id)
      assertTrue(buyRes.transaction?.isSandbox == true)
      assertEquals(IapProductState.Owned, provider.get("pro")?.state)
      assertTrue(provider.hasActiveEntitlement("pro"))
      assertTrue(provider.isSandboxEntitlement("pro"))
      assertEquals(1, approvedEvents)
      assertEquals(1, finishedEvents)

      // Server receipt verification.
      val ver = provider.verify(provider.get("pro")!!, "https://api.test/iap/verify", mapOf("userId" to "user-42"))
      assertTrue(ver.valid)
      assertTrue(ver.isActive == true)
      assertTrue(ver.isSandbox)
      assertEquals("pro", ver.plan)
      assertEquals("pro_monthly", verifiedPayload?.get("productId")?.jsonPrimitive?.contentOrNull)
      assertEquals(
        "tx-sandbox-1",
        verifiedPayload
          ?.get("transaction")
          ?.jsonObject
          ?.get("id")
          ?.jsonPrimitive
          ?.contentOrNull,
      )

      // Restore returns owned products.
      val restored = provider.restore()
      assertEquals(listOf("pro_monthly"), restored.map { it.id })

      // Manage subscriptions falls back to managementUrl when native sheet returns false.
      provider.manageSubscriptions()
      assertEquals("https://apps.apple.com/account/subscriptions", openedManagementUrl)
      openedManagementUrl = null
      managedNative = true
      provider.manageSubscriptions()
      assertNull(openedManagementUrl)

      // Advancing clock past expiration transitions product Owned -> Valid and emits Expired.
      var expiredCount = 0
      provider.on(IapEvent.Expired) { expiredCount++ }
      now = Instant.parse("2027-02-01T00:00:00Z")
      customerListener?.invoke(currentCustomerInfo)
      assertFalse(provider.hasActiveEntitlement("pro"))
      assertFalse(provider.get("pro")!!.owned)
      assertEquals(IapProductState.Valid, provider.get("pro")?.state)
      assertEquals(1, expiredCount)

      // Missing API key throws on initialize.
      val badProvider = createRevenueCatIapProvider(RevenueCatIapConfig(platform = IapPlatform.Ios, plugin = fakePlugin))
      assertFailsWith<IllegalStateException> { badProvider.initialize() }

      provider.destroy()
    }
}
