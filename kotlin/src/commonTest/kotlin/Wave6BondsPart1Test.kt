@file:OptIn(
  kotlin.time.ExperimentalTime::class,
  kotlinx.coroutines.ExperimentalCoroutinesApi::class,
)

package dev.molecule

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.datetime.LocalDate
import kotlinx.datetime.TimeZone
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant
import androidx.compose.ui.input.key.Key as ComposeKey

class Wave6BondsPart1Test {
  // 1. @molecule/app-analytics-mixpanel
  @Test
  fun test01AnalyticsMixpanelBond() =
    runTest {
      val warnings = mutableListOf<String>()
      val unconfiguredRequests = mutableListOf<MixpanelRequest>()
      val noop =
        createMixpanelProvider(
          options = MixpanelOptions(token = ""),
          transport = { unconfiguredRequests += it },
          onWarn = { warnings += it },
        )
      assertFalse(noop.isInitialized)
      assertTrue(warnings.single().contains("VITE_MIXPANEL_TOKEN"))
      noop.track(AnalyticsEvent("ignored"))
      assertTrue(unconfiguredRequests.isEmpty())

      val requests = mutableListOf<MixpanelRequest>()
      val hookOrder = mutableListOf<String>()
      val provider =
        createMixpanelProvider(
          options =
            MixpanelOptions(
              token = "mp-tok-123",
              beforeSendEvents =
                listOf { payload ->
                  hookOrder += "user-before-send"
                  payload
                },
            ),
          transport = { requests += it },
        )
      assertTrue(provider.isInitialized)

      provider.identify(
        AnalyticsUser(
          userId = "user-42",
          email = "u@example.com",
          name = "Ada",
          traits = buildJsonObject { put("secret_token", "sk-live-secret") },
        ),
      )
      assertEquals("user-42", provider.distinctId)
      assertEquals("/track", requests[0].endpoint)
      assertEquals("\$identify", requests[0].payload["event"]?.jsonPrimitive?.content)
      assertEquals("/engage", requests[1].endpoint)
      assertEquals(
        "u@example.com",
        requests[1]
          .payload["\$set"]
          ?.jsonObject
          ?.get("\$email")
          ?.jsonPrimitive
          ?.content,
      )

      provider.track(
        AnalyticsEvent(
          name = "Purchase",
          properties =
            buildJsonObject {
              put("\$current_url", "https://alice:pw@app.test/checkout?token=abc")
              put("amount", 99)
            },
        ),
      )
      assertEquals(listOf("user-before-send"), hookOrder)
      val trackedProps = requests[2].payload["properties"]?.jsonObject
      assertNotNull(trackedProps)
      assertFalse(
        trackedProps["\$current_url"]
          ?.jsonPrimitive
          ?.content
          .orEmpty()
          .contains("pw"),
      )

      provider.page(AnalyticsPage(path = "/pricing", name = "Pricing", url = "https://app.test/pricing"))
      assertEquals("Page View", requests[3].payload["event"]?.jsonPrimitive?.content)
      assertEquals(
        "/pricing",
        requests[3]
          .payload["properties"]
          ?.jsonObject
          ?.get("page_path")
          ?.jsonPrimitive
          ?.content,
      )

      provider.group("org-9", buildJsonObject { put("plan", "pro") })
      assertEquals("org-9", provider.groupId)
      assertEquals("/groups", requests[4].endpoint)
      assertEquals("company", requests[4].payload["\$group_key"]?.jsonPrimitive?.content)

      provider.recordReplay(
        payload = buildJsonObject { put("url", "https://app.test/x?api_key=secret") },
        queryParams = mapOf("token" to "raw-secret", "format" to "gzip"),
        compressed = true,
      )
      val replayReq = requests.last()
      assertEquals("/record", replayReq.endpoint)
      assertEquals("[REDACTED]", replayReq.queryParams["token"])
      assertTrue(replayReq.compressed)

      val scrubbed = scrubMixpanelReplayUrl("https://api.mixpanel.com/record?api_key=xyz&page=1")
      assertTrue("api_key=[REDACTED]" in scrubbed)
      assertTrue("page=1" in scrubbed)

      provider.createAlias("alias-1")
      provider.flush()
      provider.reset()
      assertNull(provider.distinctId)
      assertNull(provider.groupId)
    }

  // 2. @molecule/app-analytics-posthog
  @Test
  fun test02AnalyticsPostHogBond() =
    runTest {
      val warnings = mutableListOf<String>()
      val noop = createPostHogProvider(PostHogOptions(apiKey = null), onWarn = { warnings += it })
      assertFalse(noop.isInitialized)
      assertTrue(warnings.single().contains("VITE_POSTHOG_KEY"))

      val dupWarnings = mutableListOf<String>()
      val requests = mutableListOf<PostHogRequest>()
      val provider =
        createPostHogProvider(
          options =
            PostHogOptions(
              apiKey = "phc_test_key",
              host = "https://eu.i.posthog.com/",
              alreadyLoaded = true,
            ),
          transport = { requests += it },
          onWarn = { dupWarnings += it },
        )
      assertTrue(provider.isInitialized)
      assertTrue(dupWarnings.single().contains("FIRST configuration wins"))
      assertEquals("https://eu.i.posthog.com", provider.apiHost)

      provider.addBeforeSend { payload ->
        buildJsonObject {
          payload.forEach { (k, v) -> put(k, v) }
          put("hook_ran", JsonPrimitive(true))
        }
      }
      // Observer mutating its map must NOT alter the outbound transport request.
      val unsubObserver =
        provider.onEventCaptured { observed ->
          observed["event"] = JsonPrimitive("TAMPERED")
        }

      provider.identify(AnalyticsUser("u-7", email = "dev@example.com", name = "Grace"))
      assertEquals("u-7", provider.distinctId)
      assertEquals("https://eu.i.posthog.com/capture/", requests[0].url)
      assertEquals("\$identify", requests[0].payload["event"]?.jsonPrimitive?.content)

      provider.track(
        AnalyticsEvent(
          name = "button_clicked",
          properties = buildJsonObject { put("\$current_url", "https://user:pass@site.test/?token=secret") },
          timestamp = "2026-12-01T10:00:00Z",
        ),
      )
      assertEquals("button_clicked", requests[1].payload["event"]?.jsonPrimitive?.content)
      assertEquals("2026-12-01T10:00:00Z", requests[1].payload["timestamp"]?.jsonPrimitive?.content)
      assertFalse(
        requests[1]
          .payload["properties"]
          ?.jsonObject
          ?.get("\$current_url")
          ?.jsonPrimitive
          ?.content
          .orEmpty()
          .contains("pass"),
      )

      provider.page(AnalyticsPage(path = "/docs", url = "https://site.test/docs", referrer = "https://google.com"))
      assertEquals("\$pageview", requests[2].payload["event"]?.jsonPrimitive?.content)

      provider.group("acme", buildJsonObject { put("tier", "enterprise") })
      assertEquals("\$groupidentify", requests[3].payload["event"]?.jsonPrimitive?.content)

      unsubObserver()
      provider.flush()
      provider.reset()
      assertNull(provider.distinctId)
    }

  // 3. @molecule/app-audio-expo
  @Test
  fun test03AudioExpoBond() =
    runTest {
      class FakeExpoPlayer(
        initialSource: String?,
      ) : ExpoAudioPlayerDriver {
        override var volume: Float = 1f
        override var loop: Boolean = false
        override var duration: Double = 30.0
        override var currentTime: Double = 0.0
        override var playing: Boolean = false
        val replaced = mutableListOf<String>()
        val seeks = mutableListOf<Double>()
        var playCalls = 0
        var pauseCalls = 0
        var released = false
        var lastSource = initialSource
        private val listeners = mutableListOf<(ExpoPlaybackStatus) -> Unit>()

        override fun play() {
          playCalls++
          playing = true
        }

        override fun pause() {
          pauseCalls++
          playing = false
        }

        override suspend fun seekTo(positionSeconds: Double) {
          seeks += positionSeconds
          currentTime = positionSeconds
        }

        override fun replace(source: String) {
          replaced += source
          lastSource = source
        }

        override fun addStatusListener(listener: (ExpoPlaybackStatus) -> Unit): () -> Unit {
          listeners += listener
          return { listeners.remove(listener) }
        }

        override fun release() {
          released = true
        }

        fun emit(status: ExpoPlaybackStatus) {
          listeners.toList().forEach { it(status) }
        }
      }

      class FakeAppState : ExpoAppStateDriver {
        override var currentState: String = "active"
        private val listeners = mutableListOf<(String) -> Unit>()

        override fun addChangeListener(listener: (String) -> Unit): () -> Unit {
          listeners += listener
          return { listeners.remove(listener) }
        }

        fun transition(next: String) {
          currentState = next
          listeners.toList().forEach { it(next) }
        }
      }

      lateinit var driver: FakeExpoPlayer
      val appState = FakeAppState()
      var endCount = 0
      val provider =
        createExpoAudioProvider(
          createNativePlayer = { src, _ -> FakeExpoPlayer(src).also { driver = it } },
          scope = this,
          appState = appState,
          config = ExpoAudioConfig(platform = NativePlatform.Android, sourceLoadTimeoutMs = 500L),
        )
      assertEquals("expo", provider.name)

      val player =
        provider.createPlayer(
          AudioPlayerOptions(
            src = listOf("https://cdn.test/a.mp3", "", "https://cdn.test/b.mp3"),
            volume = 2.0f,
            onEnd = { endCount++ },
          ),
        )
      assertEquals(1f, player.getVolume())
      assertEquals("https://cdn.test/a.mp3", driver.lastSource)

      // Source failure falls back to next URL.
      driver.emit(ExpoPlaybackStatus(playbackState = "failed"))
      assertEquals(listOf("https://cdn.test/b.mp3"), driver.replaced)

      // Mark loaded so timeout clears, then play and verify Android background pause/resume.
      driver.emit(ExpoPlaybackStatus(isLoaded = true, playbackState = "ready", duration = 30.0))
      player.play()
      assertTrue(player.isPlaying())
      appState.transition("background")
      assertFalse(player.isPlaying())
      assertEquals(1, driver.pauseCalls)
      appState.transition("active")
      assertTrue(player.isPlaying())

      // End fires once; subsequent play() rewinds to 0 before calling play().
      driver.emit(ExpoPlaybackStatus(isLoaded = true, playbackState = "ended", currentTime = 30.0, duration = 30.0, didJustFinish = true))
      driver.emit(ExpoPlaybackStatus(isLoaded = true, playbackState = "ended", currentTime = 30.0, duration = 30.0, didJustFinish = true))
      assertEquals(1, endCount)
      val playsBeforeReplay = driver.playCalls
      player.play()
      runCurrent()
      assertEquals(0.0, driver.seeks.last())
      assertEquals(playsBeforeReplay + 1, driver.playCalls)

      player.destroy()
      player.destroy()
      assertTrue(driver.released)
      assertEquals(0f, player.getVolume())
      assertFalse(player.isPlaying())
    }

  // 4. @molecule/app-audio-howler
  @Test
  fun test04AudioHowlerBond() =
    runTest {
      var globalVol = 1f
      val globalDriver =
        object : HowlerGlobalDriver {
          override fun setGlobalVolume(volume: Float) {
            globalVol = volume
          }

          override fun getGlobalVolume(): Float = globalVol
        }

      class FakeHowl(
        val sources: List<String>,
        private var vol: Float,
      ) : HowlInstanceDriver {
        var seekVal: Double? = null
        var isPlaying = false
        var unloaded = false
        var offCalled = false
        private val handlers = mutableMapOf<String, MutableList<() -> Unit>>()

        override fun play() {
          isPlaying = true
          trigger("play")
        }

        override fun pause() {
          isPlaying = false
          trigger("pause")
        }

        override fun stop() {
          isPlaying = false
          seekVal = 0.0
          trigger("stop")
        }

        override fun seek(timeSeconds: Double) {
          seekVal = timeSeconds
        }

        override fun readSeek(): Double? = seekVal

        override fun setVolume(volume: Float) {
          vol = volume
        }

        override fun getVolume(): Float = vol

        override fun duration(): Double = 45.0

        override fun playing(): Boolean = isPlaying

        override fun on(
          event: String,
          handler: () -> Unit,
        ) {
          handlers.getOrPut(event) { mutableListOf() } += handler
        }

        override fun off() {
          offCalled = true
          handlers.clear()
        }

        override fun unload() {
          unloaded = true
        }

        fun trigger(event: String) {
          handlers[event]?.toList()?.forEach { it() }
        }
      }

      lateinit var howl: FakeHowl
      val progressEvents = mutableListOf<Pair<Double, Double>>()
      var ended = 0
      val provider =
        createHowlerProvider(
          config = HowlerConfig(html5 = true, volume = 0.5f, progressIntervalMs = 20L),
          howlFactory = { src, _, _, vol, _ -> FakeHowl(src, vol).also { howl = it } },
          globalDriver = globalDriver,
          scope = this,
        )
      assertEquals("howler", provider.name)
      assertEquals(0.5f, globalVol)

      val player =
        provider.createPlayer(
          AudioPlayerOptions(
            src = listOf("track.ogg", ""),
            volume = 0.8f,
            onProgress = { pos, dur -> progressEvents += pos to dur },
            onEnd = { ended++ },
          ),
        )
      assertEquals(listOf("track.ogg"), howl.sources)
      // Pre-load seek returns null -> getCurrentTime() guards to 0.0.
      assertEquals(0.0, player.getCurrentTime())

      howl.trigger("load")
      assertEquals(1, progressEvents.size)

      player.seek(-5.0)
      assertEquals(0.0, howl.seekVal)
      player.seek(12.5)
      assertEquals(12.5, player.getCurrentTime())

      player.play()
      advanceTimeBy(25L)
      runCurrent()
      assertTrue(progressEvents.size >= 2)

      howl.trigger("end")
      assertEquals(1, ended)

      player.destroy()
      assertTrue(howl.offCalled)
      assertTrue(howl.unloaded)
      assertEquals(0.0, player.getDuration())
      assertFalse(player.isPlaying())
    }

  // 5. @molecule/app-audio-recording-expo
  @Test
  fun test05AudioRecordingExpoBond() =
    runTest {
      class FakeRecorder : ExpoRecorderDriver {
        override var uri: String? = "/tmp/rec.m4a"
        var recording = false
        var stopped = false
        var released = false
        var durationMs = 2500.0
        private val listeners = mutableListOf<(ExpoRecordingStatus) -> Unit>()

        override suspend fun prepareToRecordAsync() = Unit

        override fun record() {
          recording = true
        }

        override fun pause() {
          recording = false
        }

        override suspend fun stop() {
          recording = false
          stopped = true
        }

        override fun release() {
          released = true
        }

        override fun getStatus(): ExpoRecordingStatus =
          ExpoRecordingStatus(canRecord = true, isRecording = recording, durationMillis = durationMs)

        override fun addStatusListener(listener: (ExpoRecordingStatus) -> Unit): () -> Unit {
          listeners += listener
          return { listeners.remove(listener) }
        }
      }

      val modes = mutableListOf<ExpoAudioMode>()
      val deleted = mutableListOf<String>()
      var permGranted = true
      lateinit var recorder: FakeRecorder

      fun makeDriver(platform: NativePlatform): ExpoRecordingDriver =
        object : ExpoRecordingDriver {
          override val platform: NativePlatform = platform

          override suspend fun requestPermissions(): Boolean = permGranted

          override suspend fun setAudioMode(mode: ExpoAudioMode) {
            modes += mode
          }

          override fun createRecorder(): ExpoRecorderDriver = FakeRecorder().also { recorder = it }

          override suspend fun readRecordingBytes(uri: String): ByteArray = byteArrayOf(1, 2, 3, 4)

          override suspend fun deleteFile(
            uri: String,
            idempotent: Boolean,
          ) {
            deleted += uri
          }
        }

      // Unsupported platform fails with Unsupported.
      val webProvider = createExpoRecordingProvider(makeDriver(NativePlatform.Web), this)
      val unsupported = assertFailsWith<RecordingFailure> { webProvider.start(null) }
      assertEquals(RecordingError.Unsupported, unsupported.code)

      // Permission denial must NOT mutate audio mode.
      permGranted = false
      val deniedProvider = createExpoRecordingProvider(makeDriver(NativePlatform.Ios), this)
      val denied = assertFailsWith<RecordingFailure> { deniedProvider.start(null) }
      assertEquals(RecordingError.PermissionDenied, denied.code)
      assertTrue(modes.isEmpty())

      // Successful iOS recording + mutex preventing overlap + stop while paused.
      permGranted = true
      val mutex = ExpoRecordingMutex()
      val iosProvider = createExpoRecordingProvider(makeDriver(NativePlatform.Ios), this, mutex = mutex)
      val session = iosProvider.start(null)
      assertTrue(mutex.inUse)
      assertTrue(modes.first().allowsRecording)
      assertTrue(modes.first().playsInSilentMode)

      val overlap = assertFailsWith<RecordingFailure> { iosProvider.start(null) }
      assertEquals(RecordingError.StartFailed, overlap.code)

      session.pause()
      assertEquals(2.5, session.getDurationSeconds())
      session.stop()
      val recorded = assertIs<RecordingResult.Recorded>(session.result.await())
      assertEquals("audio/mp4", recorded.recording.mimeType)
      assertEquals(2, recorded.recording.durationSeconds)
      assertTrue(recorder.stopped)
      assertTrue(recorder.released)
      assertFalse(mutex.inUse)

      // Discard deletes temp file idempotently.
      val discardSession = iosProvider.start(null)
      discardSession.discard()
      val discarded = discardSession.result.await()
      assertEquals(RecordingResult.Discarded, discarded)
      assertTrue(deleted.any { it.contains("rec.m4a") })
    }

  // 6. @molecule/app-calendar-fullcalendar
  @Test
  fun test06CalendarFullCalendarBond() {
    val provider =
      createFullCalendarProvider(
        FullCalendarConfig(
          defaultView = CalendarView.Month,
          defaultFirstDay = 1,
          allowEventOverlap = false,
          minEventDurationMinutes = 30,
        ),
      )
    assertEquals("fullcalendar", provider.name)

    val t1 = Instant.parse("2026-06-10T09:00:00Z")
    val t2 = Instant.parse("2026-06-10T10:00:00Z")
    val t3 = Instant.parse("2026-06-10T11:00:00Z")
    val clicked = mutableListOf<String>()
    val cal =
      provider.createCalendar(
        events =
          listOf(
            ScheduledEvent("e1", "Standup", t1, t2),
            ScheduledEvent("e2", "Review", t2, t3),
          ),
        zone = TimeZone.UTC,
        date = LocalDate(2026, 6, 10),
        editable = true,
        onEvent = { clicked += it.id },
      )

    // Step month / week / day.
    cal.next()
    assertEquals(LocalDate(2026, 7, 10), cal.date)
    cal.switchView(CalendarView.Week)
    cal.previous()
    assertEquals(LocalDate(2026, 7, 3), cal.date)
    cal.switchView(CalendarView.Day)
    cal.next()
    assertEquals(LocalDate(2026, 7, 4), cal.date)

    // Half-open overlap: moving e1 into e2's range is rejected, touching edge is allowed.
    assertFalse(cal.handleEventDrop("e1", t1 + 30.minutes, t2 + 30.minutes))
    assertTrue(cal.handleEventDrop("e1", t3, t3 + 60.minutes))

    // Resize clamps duration to >= minEventDurationMinutes (30m).
    assertTrue(cal.handleEventResize("e2", t2, t2 + 5.minutes))
    val resized = cal.events.first { it.id == "e2" }
    assertEquals(t2 + 30.minutes, resized.end)

    // Programmatic add is never blocked by allowEventOverlap = false.
    cal.add(ScheduledEvent("e3", "Forced", t2, t3))
    assertEquals(3, cal.events.size)

    cal.handleEventClick("e3")
    assertEquals(listOf("e3"), clicked)
    cal.destroy()
  }

  // 7. @molecule/app-charts-chartjs
  @Test
  fun test07ChartsChartJsBond() {
    val provider = createChartJsProvider()
    assertEquals("chartjs", provider.getName())
    assertFalse(provider.isRegistered())

    val series = listOf(ChartSeries("s1", "Sales", listOf(ChartPoint(0.0, 10.0), ChartPoint(1.0, 25.0))))
    val areaSpec = provider.buildChartJsSpec(ChartConfig(ChartType.Area, "Growth", series, listOf("Q1", "Q2")))
    assertEquals("line", areaSpec.chartJsType)
    assertTrue(areaSpec.datasets.single().fill)
    assertEquals("polarArea", provider.resolveChartJsType(ChartType.Polar))

    // Lazy one-time registration across multiple charts.
    val chart1 = provider.createChartJsInstance(ChartConfig(ChartType.Bar, "Bars", series, listOf("Q1", "Q2")))
    val chart2 = provider.createChart(ChartConfig(ChartType.Doughnut, "Share", series))
    assertTrue(provider.isRegistered())
    assertEquals(1, provider.registrationCount)
    assertNotNull(chart2)

    // Unsupported chart types reject with actionable error.
    for (unsupported in listOf(ChartType.Heatmap, ChartType.Treemap, ChartType.Funnel, ChartType.Gauge, ChartType.Candlestick)) {
      assertFailsWith<IllegalArgumentException> {
        provider.createChart(ChartConfig(unsupported, "Bad", series))
      }
    }

    provider.registerPlugin("zoom", "zoom-plugin")
    provider.setDefaults(mapOf("responsive" to true))
    assertEquals("zoom-plugin", provider.getPlugins()["zoom"])
    assertEquals(true, provider.getDefaults()["responsive"])

    chart1.resize()
    assertEquals(1, chart1.resizeCount)
    assertTrue(chart1.toBase64Image().startsWith("data:image/png;base64,"))
    chart1.hideDataset(0)
    assertTrue(chart1.getVisibleDatasets().isEmpty())
    chart1.toggleDataset(0)
    assertEquals(listOf(0), chart1.getVisibleDatasets())
    chart1.addData("Q3", listOf(40.0))
    assertEquals(
      3,
      chart1.config.datasets
        .single()
        .points.size,
    )
    chart1.destroy()
    assertTrue(chart1.destroyed)
  }

  // 8. @molecule/app-client-search-minisearch
  @Test
  fun test08ClientSearchMinisearchBond() {
    data class Doc(
      val id: String,
      val title: String,
      val tag: String,
    )

    val provider = createMinisearchProvider(MinisearchConfig(combineWith = MinisearchCombineWith.AND))
    assertEquals("minisearch", provider.name)
    val options =
      SearchOptions<Doc>(
        id = { it.id },
        fields = setOf("title", "tag"),
        values = { d, f -> if (f == "title") listOf(d.title) else listOf(d.tag) },
        boost = mapOf("title" to 2.0),
      )
    val index =
      provider.createIndex(
        listOf(
          Doc("1", "kotlin multiplatform guide", "mobile"),
          Doc("2", "guide to mobile kotlin", "mobile"),
          Doc("3", "rust systems handbook", "systems"),
        ),
        options,
      )

    // Browse mode returns insertion order with score 0.0.
    val browse = index.search(SearchQuery(text = ""))
    assertEquals(listOf("1", "2", "3"), browse.map { it.id })
    assertTrue(browse.all { it.score == 0.0 })

    // Phrase adjacency boost (2.5x) ranks exact phrase doc above split words.
    val phraseHits = index.search("kotlin multiplatform")
    assertEquals("1", phraseHits.first().id)

    // AND -> OR fallback retains docs matching >= half of typed terms.
    val fallbackHits = index.search("kotlin nonexistent")
    assertTrue(fallbackHits.any { it.id == "1" })

    // Suggest returns empty on blank, matches prefix otherwise.
    assertTrue(index.suggest("   ").isEmpty())
    assertTrue("kotlin" in index.suggest("kot"))

    // Duplicate add throws; replace succeeds; remove ignores unknown.
    assertFailsWith<IllegalArgumentException> { index.add(Doc("1", "dup", "x")) }
    index.replace(Doc("1", "updated kotlin title", "mobile"))
    index.remove("missing-id")
    assertEquals(3, index.size)
  }

  // 9. @molecule/app-code-editor-monaco
  @Test
  fun test09CodeEditorMonacoBond() =
    runTest {
      assertEquals(250_000, LSP_MAX_DOCUMENT_CHARS)
      assertTrue(lspCanCarry("hello"))
      assertFalse(lspCanCarry("a".repeat(LSP_MAX_DOCUMENT_CHARS + 1)))

      val outbound = mutableListOf<JsonObject>()
      val lsp = LspClient { msg -> outbound += msg }
      val initJob = launch { lsp.initialize("file:///workspace") }
      runCurrent()
      val initId =
        outbound
          .first()["id"]
          ?.jsonPrimitive
          ?.content
          ?.toInt()
      assertNotNull(initId)
      lsp.receiveMessage(
        buildJsonObject {
          put("id", initId)
          put("result", buildJsonObject {})
        },
      )
      initJob.join()
      assertTrue(lsp.isInitialized)
      assertFalse(lsp.didOpen("file:///huge.ts", "typescript", 1, "x".repeat(LSP_MAX_DOCUMENT_CHARS + 1)))

      val editor = createMonacoProvider(MonacoConfig(), lspClient = lsp)
      assertEquals("monaco", editor.name)
      val staleGen = editor.beginMount()
      val freshGen = editor.beginMount()
      assertFalse(editor.completeMount(staleGen))
      assertTrue(editor.completeMount(freshGen))
      assertTrue(editor.tsxHighlightingRegistered)

      val changes = mutableListOf<EditorChange>()
      editor.onChange { changes += it }

      // Preview tab replaced by next preview tab, promoted on edit or pinTab.
      editor.openFile(EditorFile("src/a.ts", "const a = 1\nconst b = 2", "typescript", isPreview = true))
      editor.openFile(EditorFile("src/b.ts", "const c = 3\nconst d = 4", "typescript", isPreview = true))
      assertEquals(listOf("src/b.ts"), editor.tabs.map { it.path })

      editor.setContent("src/b.ts", "const c = 30\nconst d = 40")
      assertFalse(editor.tabs.single().isPreview)
      assertTrue(editor.tabs.single().isDirty)
      assertEquals(1, changes.size)

      // Inactive setContentSilent marks stale and flushes on setActiveTab.
      editor.openFile(EditorFile("src/c.ts", "line1\nline2", "typescript"))
      editor.setContentSilent("src/b.ts", "updated silently")
      assertTrue(editor.isModelStale("src/b.ts"))
      editor.setActiveTab("src/b.ts")
      assertFalse(editor.isModelStale("src/b.ts"))
      assertEquals("updated silently", editor.getContent("src/b.ts"))

      // LSP diagnostics counted on tab only when owner == "lsp".
      lsp.receiveMessage(
        buildJsonObject {
          put("method", "textDocument/publishDiagnostics")
          put(
            "params",
            buildJsonObject {
              put("uri", "file://src/b.ts")
              put(
                "diagnostics",
                JsonArray(
                  listOf(
                    buildJsonObject {
                      put("message", "Type mismatch")
                      put("severity", 1)
                      put(
                        "range",
                        buildJsonObject {
                          put(
                            "start",
                            buildJsonObject {
                              put("line", 0)
                              put("character", 0)
                            },
                          )
                        },
                      )
                    },
                  ),
                ),
              )
            },
          )
        },
      )
      editor.setMarkers("src/b.ts", "linter", listOf(EditorDiagnostic("src/b.ts", 1, 1, "warn", EditorDiagnosticSeverity.Warning)))
      val bTab = editor.tabs.first { it.path == "src/b.ts" }
      assertEquals(1, bTab.diagnostics.errors)
      assertEquals(0, bTab.diagnostics.warnings)

      // Diff, extraLibs, fileResolver, FixWithAI, dispose retains changeListeners.
      editor.openDiff(DiffFile("src/diff.ts", "old", "new"))
      assertEquals("off", editor.diffValidationDecorations)
      editor.closeDiff("src/diff.ts")
      editor.addExtraLib("declare const X: number;", "globals.d.ts")
      assertEquals(1, editor.getExtraLibs().size)
      editor.setFileResolver { path -> EditorFile(path, "resolved content") }
      assertTrue(editor.navigateToFile("src/nav.ts", EditorPosition(1, 1)))
      val aiReq = editor.triggerFixWithAI()
      assertNotNull(aiReq)
      assertEquals("src/nav.ts", aiReq.path)

      editor.dispose()
      editor.mount()
      editor.openFile(EditorFile("src/after.ts", "hi"))
      editor.setContent("src/after.ts", "bye")
      assertEquals(2, changes.size)
    }

  // 10. @molecule/app-command-palette-cmdk
  @Test
  fun test10CommandPaletteCmdkBond() {
    val provider = createCmdkProvider(CmdkConfig(defaultFuzzyMatch = true, defaultLoop = true))
    assertEquals("cmdk", provider.name)
    var opens = 0
    var closes = 0
    val palette =
      provider.createPalette(
        CommandOptions(
          groups =
            listOf(
              CommandGroup(
                id = "nav",
                label = "Navigation",
                priority = 10,
                commands =
                  listOf(
                    CommandItem("settings", "Open Settings", keywords = listOf("prefs"), priority = 5) { "settings-page" },
                    CommandItem("disabled", "Disabled Action", disabled = true) { null },
                  ),
              ),
              CommandGroup(
                id = "tools",
                label = "Tools",
                priority = 1,
                commands = listOf(CommandItem("format", "Format Document", priority = 2) { null }),
              ),
            ),
          pages =
            listOf(
              CommandPage(
                id = "settings-page",
                label = "Settings",
                groups = listOf(CommandGroup("s", "Prefs", listOf(CommandItem("theme", "Toggle Theme") { null }))),
              ),
            ),
          onOpen = { opens++ },
          onClose = { closes++ },
        ),
      )

    palette.open()
    palette.open()
    assertEquals(1, opens)
    assertTrue(palette.isOpen)

    // Substring scores > 2.0, fuzzy subsequence == 1.0, empty groups dropped.
    palette.search("Format")
    val filtered = palette.filteredGroups()
    assertEquals(listOf("tools"), filtered.map { it.id })
    assertTrue(palette.scoreCommand("Format", filtered.single().commands.single()) > 2.0)
    assertEquals(1.0, palette.scoreCommand("FD", filtered.single().commands.single()))

    // Disabled command ignored; returning a page id pushes that page.
    assertFalse(palette.executeCommand("disabled"))
    palette.search("")
    assertTrue(palette.executeCommand("settings"))
    assertEquals("settings-page", palette.currentPage)
    assertTrue(palette.popPage())
    assertFalse(palette.popPage())

    palette.close()
    palette.close()
    assertEquals(1, closes)
    assertEquals("", palette.query)
    assertEquals(listOf("root"), palette.pageStack)
  }

  // 11. @molecule/app-data-table-tanstack
  @Test
  fun test11DataTableTanStackBond() {
    data class Row(
      val name: String,
      val age: Int,
    )

    val provider = createTanStackDataTableProvider(TanStackTableConfig(debug = false))
    assertEquals("tanstack", provider.name)
    var changeEvents = 0
    val cols =
      listOf(
        TableColumn<Row>("name", "Name", { it.name }),
        TableColumn<Row>("age", "Age", { it.age.toString() }, comparator = compareBy { it.age }),
      )
    val table =
      provider.createTable(
        TableOptions(
          data = listOf(Row("Charlie", 35), Row("Alice", 28), Row("Bob", 42)),
          columns = cols,
          pageSize = 2,
          multiSelection = false,
          onChange = { changeEvents++ },
        ),
      )

    assertTrue(table.paginated)
    assertEquals(2, table.pagination.pageCount)
    table.sort("age", descending = false)
    assertEquals(listOf("Alice", "Charlie"), table.rows.map { it.value.name })

    table.select(0)
    table.select(1)
    assertEquals(setOf(1), table.selectedIndices)

    table.page(1)
    assertEquals(1, table.pagination.page)
    table.setData(listOf(Row("Zoe", 20)))
    assertEquals(0, table.pagination.page)
    assertTrue(table.selectedIndices.isEmpty())
    assertTrue(changeEvents >= 4)

    table.destroy()
    assertEquals(0, table.total)
  }

  // 12. @molecule/app-drag-drop-dndkit
  @Test
  fun test12DragDropDndKitCoreBond() {
    val provider = createDndKitProvider(DndKitConfig(activationDistancePx = 8.0, cancelOnEscape = true))
    assertEquals("dndkit", provider.name)
    assertEquals(SortAxis.Both, resolveSortableAxis(null, SortStrategy.Grid))
    assertEquals(SortAxis.Horizontal, resolveSortableAxis(null, SortStrategy.Horizontal))
    assertEquals(SortAxis.Vertical, resolveSortableAxis(null, null))
    assertTrue(provider.shouldActivate(distancePx = 10.0, elapsedMs = 0L))
    assertFalse(provider.shouldActivate(distancePx = 4.0, elapsedMs = 0L))

    val items = listOf(ReorderableItem("a", "A"), ReorderableItem("b", "B"), ReorderableItem("c", "C"))
    val dropped = sortableListDrop(items, sourceId = "a", targetIndex = 2)
    assertEquals(listOf("b", "c", "a"), dropped.reordered?.map { it.id })
    assertNull(sortableListDrop(items, sourceId = "a", targetIndex = 2, canceled = true).reordered)
    assertTrue(provider.announcement("pickedUp", "Task 1", 1, 3).contains("Task 1"))

    val reordered = mutableListOf<List<String>>()
    val sortable = provider.createSortable(items, strategy = SortStrategy.Grid) { next -> reordered += next.map { it.id } }
    assertEquals(SortAxis.Both, sortable.axis)
    assertTrue(sortable.begin("a"))
    assertTrue(sortable.drop("c"))
    assertEquals(listOf(listOf("b", "c", "a")), reordered)
    sortable.close()
    provider.close()
  }

  private fun assertDndKitFrameworkContract(
    adapter: DndKitFrameworkAdapter,
    expectedPackage: String,
  ) {
    assertEquals(expectedPackage, adapter.packageName)
    assertFailsWith<IllegalStateException> { adapter.useSortableItem("a") }

    val order = mutableListOf<String>()
    val items = listOf(ReorderableItem("a", "A"), ReorderableItem("b", "B"), ReorderableItem("locked", "L", locked = true))
    adapter.withSortableList(
      items = items,
      onDragEnd = { order += "dragEnd" },
      onReorder = { order += "reorder" },
    ) { ctx ->
      assertFalse(adapter.useSortableItem("a").disabled)
      assertTrue(adapter.useSortableItem("a", disabled = true).disabled)
      assertTrue(adapter.useSortableItem("locked").disabled)
      assertTrue(ctx.startDrag("a"))
      assertTrue(adapter.useSortableItem("a").dragging)
      ctx.dragOver("b")
      assertTrue(adapter.useSortableItem("b").over)
      val res = ctx.endDrag(targetIndex = 1)
      assertEquals(listOf("b", "a", "locked"), res.reordered?.map { it.id })
    }
    assertEquals(listOf("dragEnd", "reorder"), order)
  }

  // 13. @molecule/app-drag-drop-dndkit-angular
  @Test
  fun test13DragDropDndKitAngularBond() {
    assertDndKitFrameworkContract(createDndKitAngularAdapter(), "@molecule/app-drag-drop-dndkit-angular")
  }

  // 14. @molecule/app-drag-drop-dndkit-react
  @Test
  fun test14DragDropDndKitReactBond() {
    assertDndKitFrameworkContract(createDndKitReactAdapter(), "@molecule/app-drag-drop-dndkit-react")
  }

  // 15. @molecule/app-drag-drop-dndkit-solid
  @Test
  fun test15DragDropDndKitSolidBond() {
    assertDndKitFrameworkContract(createDndKitSolidAdapter(), "@molecule/app-drag-drop-dndkit-solid")
  }

  // 16. @molecule/app-drag-drop-dndkit-svelte
  @Test
  fun test16DragDropDndKitSvelteBond() {
    assertDndKitFrameworkContract(createDndKitSvelteAdapter(), "@molecule/app-drag-drop-dndkit-svelte")
  }

  // 17. @molecule/app-drag-drop-dndkit-vue
  @Test
  fun test17DragDropDndKitVueBond() {
    assertDndKitFrameworkContract(createDndKitVueAdapter(), "@molecule/app-drag-drop-dndkit-vue")
  }

  // 18. @molecule/app-file-picker-expo
  @Test
  fun test18FilePickerExpoBond() =
    runTest {
      assertEquals(listOf("image/*", "application/pdf"), chooserTypes("image/*, application/pdf"))
      assertEquals(listOf("*/*"), chooserTypes(".pdf, image/*"))
      assertEquals(listOf("*/*"), chooserTypes("*"))

      var capturedTypes: List<String> = emptyList()
      var nextResult = ExpoDocumentPickerResult(canceled = true)
      var nextInfo = ExpoFileInfo(exists = true, isDirectory = false, size = 5L)
      val driver =
        object : ExpoDocumentPickerDriver {
          override suspend fun getDocumentAsync(
            types: List<String>,
            multiple: Boolean,
            copyToCacheDirectory: Boolean,
          ): ExpoDocumentPickerResult {
            capturedTypes = types
            return nextResult
          }

          override suspend fun getInfoAsync(uri: String): ExpoFileInfo = nextInfo

          override suspend fun readAsBase64Async(uri: String): String = "SGVsbG8=" // "Hello"
        }

      val picker = createExpoFilePickerProvider(driver)
      assertEquals("expo", picker.name)

      // Cancel returns empty list.
      assertTrue(picker.pickFiles(FilePickerOptions(accept = ".txt")).isEmpty())
      assertEquals(listOf("*/*"), capturedTypes)

      // Authoritative filtering, stat fallback for missing size, lazy base64 decode, and appendTo.
      nextResult =
        ExpoDocumentPickerResult(
          canceled = false,
          assets =
            listOf(
              ExpoDocumentAsset("file:///cache/doc.txt", "doc.txt", size = null, mimeType = "text/plain"),
              ExpoDocumentAsset("file:///cache/bad.exe", "bad.exe", size = 10L, mimeType = "application/octet-stream"),
            ),
        )
      val picked = picker.pickFiles(FilePickerOptions(accept = ".txt", multiple = true))
      assertEquals(listOf("doc.txt"), picked.map { it.name })
      assertEquals(5L, picked.single().size)
      assertContentEquals("Hello".encodeToByteArray(), picked.single().bytes(100))

      val form = mutableListOf<MultipartFormField>()
      val part = picked.single().appendTo(form, "upload")
      assertEquals(1, form.size)
      assertEquals("upload", part.fieldName)
      assertEquals("text/plain", part.contentType)

      val nativeForm = mutableListOf<Pair<String, ExpoFormPart>>()
      val handlePart = picker.lastPickedHandles.single().appendTo(nativeForm, "file")
      assertEquals(1, nativeForm.size)
      assertEquals("file:///cache/doc.txt", handlePart.uri)

      // Missing/invalid file stat throws localized I18nError.
      nextResult = ExpoDocumentPickerResult(canceled = false, assets = listOf(ExpoDocumentAsset("file:///gone", "gone.txt", size = null)))
      nextInfo = ExpoFileInfo(exists = false, size = null)
      val err = assertFailsWith<I18nError> { picker.pickFiles(FilePickerOptions()) }
      assertEquals("filePicker.error.invalidFile", err.i18nKey)
    }

  // 19. @molecule/app-file-upload-filepond
  @Test
  fun test19FileUploadFilepondBond() =
    runTest {
      val destination = UploadDestination("https://uploads.test/files")
      val failedItems = mutableListOf<UploadItem>()
      val rejectedMessages = mutableListOf<List<String>>()
      val completedItems = mutableListOf<UploadItem>()
      var statusObservedDuringAbort: UploadStatus? = null
      var attemptCount = 0
      lateinit var session: FilepondSession

      val provider =
        createFilepondProvider(
          config = FilepondConfig(timeoutMs = 200L, maxConcurrent = 1),
          abortableTransport = { _, file, _, onProgress, onRegisterAbort ->
            attemptCount++
            if (file.name == "slow.txt") {
              delay(500L)
              """{"ok":true}"""
            } else if (file.name == "cancel-me.txt") {
              val localDeferred = CompletableDeferred<String>()
              onRegisterAbort {
                // Critical FilePond invariant: status must ALREADY be Cancelled before abort runs.
                statusObservedDuringAbort = session.files.firstOrNull { it.file.name == "cancel-me.txt" }?.status
                localDeferred.completeExceptionally(IllegalStateException("aborted by client"))
              }
              onProgress(25)
              localDeferred.await()
            } else {
              onProgress(100)
              """{"id":"1"}"""
            }
          },
        )
      assertEquals("filepond", provider.name)

      session =
        provider.createSession(
          scope = this,
          options =
            UploadOptions(
              destination = destination,
              validation = FileValidation(maxSize = 100, minSize = 1, extensions = listOf(".txt")),
              autoUpload = false,
              concurrency = 1,
              events =
                UploadEvents(
                  failed = { failedItems += it },
                  rejected = { _, errs -> rejectedMessages += errs },
                  complete = { completedItems += it },
                ),
            ),
        )

      // Localized validation rejects bad extension.
      val bad = PickedFile("malware.bin", 4, "application/octet-stream") { byteArrayOf(1, 2, 3, 4) }
      val cancelFile = PickedFile("cancel-me.txt", 2, "text/plain") { byteArrayOf(1, 2) }
      val slowFile = PickedFile("slow.txt", 2, "text/plain") { byteArrayOf(3, 4) }
      val okFile = PickedFile("ok.txt", 2, "text/plain") { byteArrayOf(5, 6) }
      val accepted = session.add(listOf(bad, cancelFile, slowFile, okFile))
      assertEquals(3, accepted.size)
      assertTrue(rejectedMessages.single().single().contains("extension", ignoreCase = true))

      // Verify cancel-before-abort prevents spurious onError.
      val cancelId = accepted[0].id
      val slowId = accepted[1].id
      val okId = accepted[2].id
      session.upload()
      runCurrent()
      session.cancel(cancelId)
      runCurrent()
      assertEquals(UploadStatus.Cancelled, statusObservedDuringAbort)
      assertTrue(failedItems.none { it.id == cancelId })

      // Timeout rejects slow upload with "Upload timed out" and queue advances to ok.txt.
      advanceTimeBy(250L)
      runCurrent()
      assertEquals(UploadStatus.Error, session.get(slowId)?.status)
      assertEquals("Upload timed out", session.get(slowId)?.error)
      assertEquals(UploadStatus.Complete, session.get(okId)?.status)
      assertEquals(listOf(okId), completedItems.map { it.id })
      assertEquals(3, attemptCount)

      // Retry resets Error/Cancelled to Idle with progress 0.
      session.retryAll()
      assertEquals(UploadStatus.Idle, session.get(cancelId)?.status)
      assertEquals(UploadStatus.Idle, session.get(slowId)?.status)
      assertEquals(0, session.get(cancelId)?.progress)
      session.destroy()
      assertTrue(session.files.isEmpty())

      // Also verify UploadProvider.create() produces a working UploadQueue.
      val queue = provider.create(this, UploadOptions(destination))
      assertNotNull(queue)
      queue.destroy()
    }

  // 20. @molecule/app-gallery-photoswipe
  @Test
  fun test20GalleryPhotoSwipeBond() {
    val drivers = mutableListOf<InMemoryPhotoSwipeDriver>()
    val provider =
      createPhotoSwipeProvider(
        config = PhotoSwipeConfig(zoomable = false, showCounter = true),
        driverFactory = { opts -> InMemoryPhotoSwipeDriver(opts).also { drivers += it } },
      )
    assertEquals("photoswipe", provider.name)

    val items =
      listOf(
        GalleryItem("https://img.test/1.jpg", 800, 600, thumbnail = "https://img.test/1-thumb.jpg", alt = "One"),
        GalleryItem("https://img.test/2.jpg", 800, 600, thumbnail = "https://img.test/2-thumb.jpg", alt = "Two"),
      )
    var closeCalls = 0
    val gallery =
      provider.createGallery(
        PhotoSwipeGalleryOptions(
          items = items,
          zoomable = true, // per-gallery override over config zoomable = false
          showCounter = false, // per-gallery override over config showCounter = true
          onClose = { closeCalls++ },
        ),
      )

    // Lazy instantiation: driver not created until open(); thumbnail mapped to msrc.
    assertEquals(0, gallery.initCount)
    assertTrue(gallery.resolvedZoomable)
    assertFalse(gallery.resolvedShowCounter)
    assertEquals("https://img.test/1-thumb.jpg", gallery.slides[0].msrc)

    // close() when never opened STILL fires onClose.
    gallery.close()
    assertEquals(1, closeCalls)

    // Pre-open navigation clamps/ignores invalid indices.
    gallery.goTo(99)
    assertEquals(0, gallery.currentIndex)
    gallery.next()
    assertEquals(1, gallery.currentIndex)

    // Opening once creates driver; calling open(0) while open calls goTo(0) without stacking.
    gallery.open()
    assertEquals(1, gallery.initCount)
    assertTrue(gallery.isOpen)
    gallery.open(0)
    assertEquals(1, gallery.initCount)
    assertEquals(0, gallery.currentIndex)
    assertEquals(listOf(0), drivers.single().goToHistory)

    gallery.close()
    assertFalse(gallery.isOpen)
    assertEquals(2, closeCalls)
    assertTrue(drivers.single().destroyed)
  }

  // 21. @molecule/app-http-axios
  @Test
  fun test21HttpAxiosBond() =
    runTest {
      assertEquals("https://api.test/api/users", dedupeBasePathUrl("https://api.test/api", "/api/users"))
      assertEquals("/api/users", dedupeBasePathUrl("/api", "/api/users"))
      assertEquals("https://other.test/x", dedupeBasePathUrl("https://api.test/api", "https://other.test/x"))

      val gate = AuthGateController()
      var gateAwaited = 0
      var liveToken: String? = "initial-token"
      gate.setAuthGate {
        gateAwaited++
        liveToken = "restored-token"
      }

      val seen = mutableListOf<AxiosAdapterRequest>()
      val delays = mutableListOf<Long>()
      val authEvents = mutableListOf<HttpAuthErrorEvent>()
      val keepalive = KeepaliveTracker(maxBodyBytes = 64, totalBudgetBytes = 64)
      var flakyAttempts = 0

      val client =
        createAxiosClient(
          config =
            AxiosHttpClientConfig(
              baseURL = "https://example.test/api",
              authScheme = "Token",
              retry = RetryOptions(maxRetries = 2, baseDelayMs = 10L),
            ),
          adapter = { req ->
            seen += req
            when {
              req.config.url.endsWith("/api/flaky") -> {
                flakyAttempts++
                if (flakyAttempts == 1) {
                  RawHttpResponse(503, "Unavailable", mapOf("Retry-After" to "1"), "")
                } else {
                  RawHttpResponse(200, "OK", mapOf("Content-Type" to "application/json"), """{"ok":true}""")
                }
              }
              req.config.url.endsWith("/api/unauth") ->
                RawHttpResponse(401, "Unauthorized", mapOf("Content-Type" to "application/json"), """{"error":"Expired"}""")
              else -> RawHttpResponse(200, "OK", mapOf("Content-Type" to "application/json"), """{"ok":true}""")
            }
          },
          authGate = gate,
          keepaliveTracker = keepalive,
          delayFn = { delays += it },
        )
      assertEquals(30_000L, client.config.timeoutMs)
      client.setAuthToken("static-ignored")
      client.setAuthTokenResolver { liveToken }
      client.onAuthError { authEvents += it }

      // Auth gate runs BEFORE live token resolution; base-path dedup avoids /api/api.
      val res = client.get("/api/users")
      assertEquals(200, res.status)
      assertEquals(1, gateAwaited)
      assertEquals("https://example.test/api/users", seen[0].config.url)
      assertEquals("Token restored-token", seen[0].config.headers["Authorization"])

      // Explicit per-request Authorization overrides client-owned token.
      client.get("/me", HttpRequestConfig(headers = mapOf("Authorization" to "Custom override"), skipAuthGate = true))
      assertEquals("Custom override", seen[1].config.headers["Authorization"])
      assertEquals(1, gateAwaited)

      // Bounded retry on idempotent 503 honors Retry-After; non-idempotent POST does not retry.
      val flaky = client.get("/api/flaky", HttpRequestConfig(skipAuthGate = true))
      assertEquals(200, flaky.status)
      assertEquals(2, flakyAttempts)
      assertEquals(listOf(1_000L), delays)

      // Keepalive uses fetch adapter and releases budget in finally.
      client.post("/events", buildJsonObject { put("a", 1) }, HttpRequestConfig(keepalive = true, skipAuthGate = true))
      val kaReq = seen.last()
      assertEquals("fetch", kaReq.adapter)
      assertTrue(kaReq.keepalive)
      assertEquals(0, keepalive.bytesInFlight())

      // 401 fires onAuthError and throwing error interceptors are swallowed so subsequent interceptors run.
      var secondInterceptorRan = false
      client.addErrorInterceptor { throw IllegalStateException("buggy interceptor") }
      client.addErrorInterceptor { err ->
        secondInterceptorRan = true
        err
      }
      val authErr = assertFailsWith<HttpError> { client.get("/api/unauth", HttpRequestConfig(skipAuthGate = true)) }
      assertEquals(401, authErr.status)
      assertTrue(secondInterceptorRan)
      assertEquals(1, authEvents.size)
      assertTrue(authEvents.single().sentCredentials)
    }

  // 22. @molecule/app-i18n-i18next
  @Test
  fun test22I18nI18nextBond() =
    runTest {
      val doc = I18nextDocumentTarget()
      var lazyLoaded = 0
      var contentLoaded = 0
      val notifications = mutableListOf<String>()
      val provider =
        createI18nextProvider(
          I18nextProviderConfig(
            defaultLocale = "en",
            fallbackLocale = "en",
            locales =
              listOf(
                LocaleConfig("en", "English", translations = mapOf("hello" to "Hello {{name}}")),
                LocaleConfig(
                  code = "ar",
                  name = "Arabic",
                  direction = "rtl",
                  loader = {
                    lazyLoaded++
                    mapOf("hello" to "Marhaba {{name}}")
                  },
                ),
              ),
            documentTarget = doc,
          ),
        )
      val resources = localeConfigToResources(provider.getLocales())
      assertEquals("Hello {{name}}", resources["en"]?.get("translation")?.get("hello"))

      provider.onLocaleChange { notifications += it }
      // Pre-init bundles are queued until initialize().
      provider.addTranslations("en", mapOf("queued" to "From queue"))
      assertEquals(1, provider.pendingBundleCount)

      provider.initialize()
      provider.initialize()
      assertEquals(1, provider.initCount)
      assertEquals(0, provider.pendingBundleCount)
      assertEquals("From queue", provider.t("queued"))
      assertEquals("en", doc.lang)
      assertEquals("ltr", doc.dir)
      assertEquals(1, notifications.size)

      // Unregistered locale throws localized I18nError.
      assertFailsWith<I18nError> { provider.setLocale("zz") }

      // Content + lazy loaders await BEFORE switching language.
      provider.registerContent("legal") { loc ->
        contentLoaded++
        mapOf("legal.terms" to "Terms-$loc")
      }
      val revBefore = provider.getRevision()
      provider.setLocale("ar")
      assertEquals(1, lazyLoaded)
      assertEquals(1, contentLoaded)
      assertEquals("ar", provider.getLocale())
      assertEquals("rtl", provider.getDirection())
      assertEquals("rtl", doc.dir)
      assertEquals("Marhaba Ada", provider.t("hello", TranslateOptions(values = mapOf("name" to "Ada"))))
      assertEquals("Terms-ar", provider.t("legal.terms"))
      assertTrue(provider.getRevision() > revBefore)

      // No spurious notification when identical text re-added.
      val notifCount = notifications.size
      provider.addTranslations("ar", mapOf("legal.terms" to "Terms-ar"))
      assertEquals(notifCount, notifications.size)

      assertEquals("", provider.formatNumber(Double.NaN))
      assertEquals("Invalid Date", provider.formatDate(null))
      assertEquals("in 5 minutes", provider.formatRelativeTime(5.0, RelativeTimeUnit.Minute))
      assertEquals("a, b, and c", provider.formatList(listOf("a", "b", "c"), ListFormatType.Conjunction))
    }

  // 23. @molecule/app-i18n-react-i18next
  @Test
  fun test23I18nReactI18nextBond() =
    runTest {
      val provider =
        createReactI18nextProvider(
          config =
            I18nextProviderConfig(
              defaultLocale = "en",
              locales = listOf(LocaleConfig("en", "English", translations = mapOf("title" to "<p>Welcome <strong>{{user}}</strong></p>"))),
            ),
          useSuspense = true,
        )
      assertEquals("react-i18next", provider.name)
      assertTrue(provider.useSuspense)
      assertFalse(provider.reactPluginInitialized)

      provider.initialize()
      assertTrue(provider.reactPluginInitialized)

      val hook = provider.useI18n()
      assertEquals("en", hook.locale)
      assertEquals("", hook.formatNumber(Double.NaN, 2))
      assertEquals("Invalid Date", hook.formatDate(null, false, 0L))

      val rich = provider.trans("title", TranslateOptions(values = mapOf("user" to "Luke")))
      assertEquals("portable", rich.mode)
      assertTrue(rich.nodes.isNotEmpty())
    }

  // 24. @molecule/app-keyboard-shortcuts-hotkeys
  @Test
  fun test24KeyboardShortcutsHotkeysBond() {
    val provider = createHotkeysProvider(HotkeysConfig(defaultScope = "all", enabled = true))
    assertEquals("hotkeys", provider.name)
    assertTrue(isSinglePrintablePunctuation("?"))
    assertTrue(isSinglePrintablePunctuation("/"))
    assertFalse(isSinglePrintablePunctuation("a"))
    assertTrue(isEditableHotkeyTarget("INPUT"))
    assertTrue(isEditableHotkeyTarget("DIV", contentEditable = true))

    val fired = mutableListOf<String>()
    // LIFO stack: nested modal Escape shadows outer modal without double-firing, and restores on unregister.
    val unsubOuter = provider.registerText(HotkeysTextShortcut("escape", "Close outer") { fired += "outer" })
    val unsubInner = provider.registerText(HotkeysTextShortcut("escape", "Close inner") { fired += "inner" })

    val r1 = provider.dispatchKeyInput(HotkeysKeyInput(charKey = "Escape"))
    assertTrue(r1.handled && r1.preventDefault)
    assertEquals(listOf("inner"), fired)

    unsubInner()
    val r2 = provider.dispatchKeyInput(HotkeysKeyInput(charKey = "Escape"))
    assertTrue(r2.handled)
    assertEquals(listOf("inner", "outer"), fired)
    unsubOuter()

    // Single printable punctuation bypass (`?`) ignores Ctrl/Alt/Meta and editable targets.
    val unsubHelp = provider.registerText(HotkeysTextShortcut("?", "Help", preventDefault = false) { fired += "help" })
    val punctRes = provider.dispatchKeyInput(HotkeysKeyInput(charKey = "?"))
    assertTrue(punctRes.handled && punctRes.bypassedHotkeysJs && !punctRes.preventDefault)
    assertFalse(provider.dispatchKeyInput(HotkeysKeyInput(charKey = "?", ctrl = true)).handled)
    assertFalse(provider.dispatchKeyInput(HotkeysKeyInput(charKey = "?", targetTag = "TEXTAREA")).handled)
    unsubHelp()

    // Scope filtering + disable/enable + chord stack + isPressed/releaseKeys.
    val unsubMany =
      provider.registerManyText(
        listOf(
          HotkeysTextShortcut("ctrl+k", "Editor search", scope = "editor") { fired += "editor-k" },
        ),
      )
    assertFalse(provider.dispatchKeyInput(HotkeysKeyInput(charKey = "k", ctrl = true), scope = "viewer").handled)
    assertTrue(provider.dispatchKeyInput(HotkeysKeyInput(charKey = "k", ctrl = true), scope = "editor").handled)

    provider.disable()
    assertTrue(provider.getAllTextShortcuts().none { it.enabled })
    assertFalse(provider.dispatchKeyInput(HotkeysKeyInput(charKey = "k", ctrl = true), scope = "editor").handled)
    provider.enable()
    unsubMany()

    val chord = ShortcutChord(ComposeKey.Escape)
    val unsubChord = provider.registerChordAction(chord, description = "Chord esc") { fired += "chord-esc" }
    assertTrue(provider.dispatchChord(chord).handled)
    assertTrue(provider.isPressed(ComposeKey.Escape))
    provider.releaseKeys()
    assertFalse(provider.isPressed(ComposeKey.Escape))
    assertEquals(1, provider.getAll().size)
    unsubChord()
    assertTrue(provider.getAll().isEmpty())
  }
}
