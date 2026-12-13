@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule

import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class CoreGroupC3ParityTest {
  @Test
  fun analyticsNoopCredentialSafeFacadeSdkScrubberAndGenericAutoTrackingWork() =
    runTest {
      val reg = Registry()
      assertFalse(reg.hasAnalyticsProvider())
      // Unbonded calls are silent no-ops
      reg.analyticsIdentify(AnalyticsUser("u1"))
      reg.analyticsTrack(AnalyticsEvent("ev"))
      reg.analyticsPage(AnalyticsPage())
      reg.analyticsGroup("g1")
      reg.analyticsReset()
      reg.analyticsFlush()

      val seenUsers = mutableListOf<AnalyticsUser>()
      val seenEvents = mutableListOf<AnalyticsEvent>()
      val seenPages = mutableListOf<AnalyticsPage>()
      reg.setAnalyticsProvider(
        object : AnalyticsProvider {
          override suspend fun identify(user: AnalyticsUser) {
            seenUsers += user
          }

          override suspend fun track(event: AnalyticsEvent) {
            if (event.name == "fail") error("boom")
            seenEvents += event
          }

          override suspend fun page(view: AnalyticsPage) {
            seenPages += view
          }
        },
      )
      assertTrue(reg.hasAnalyticsProvider())

      reg.analyticsIdentify(
        AnalyticsUser(
          userId = "u1",
          email = "https://u:pw@mail.test/x?token=sec",
          traits = buildJsonObject { put("apiKey", JsonPrimitive("secret")) },
        ),
      )
      reg.analyticsPage(AnalyticsPage(path = "/docs?access_token=xyz", referrer = "https://a:b@ref.test/?code=123"))
      // Provider error is swallowed by facade
      reg.analyticsTrack(AnalyticsEvent("fail"))
      assertFalse(seenUsers.single().toString().contains("sec"))
      assertFalse(seenUsers.single().toString().contains("secret"))
      assertFalse(seenPages.single().toString().contains("xyz"))
      assertFalse(seenPages.single().toString().contains("123"))

      // SDK URL scrubber preserves root token/distinct_id while scrubbing nested creds & authority userinfo
      val scrubbed =
        snapshotAnalyticsSdkUrls(
          buildJsonObject {
            put("token", JsonPrimitive("proj-tok"))
            put("distinct_id", JsonPrimitive("user-1"))
            put("\$referring_domain", JsonPrimitive("alice:pass@ref.example.com"))
            put(
              "properties",
              buildJsonObject {
                put("secret", JsonPrimitive("hide-me"))
                put("\$current_url", JsonPrimitive("https://app.test/?token=hide-url"))
              },
            )
          },
        )
      assertEquals("proj-tok", scrubbed["token"]?.jsonPrimitive?.content)
      assertEquals("user-1", scrubbed["distinct_id"]?.jsonPrimitive?.content)
      assertEquals("[REDACTED]@ref.example.com", scrubbed["\$referring_domain"]?.jsonPrimitive?.content)
      val nestedProps = scrubbed["properties"] as JsonObject
      assertEquals("[REDACTED]", nestedProps["secret"]?.jsonPrimitive?.content)
      assertFalse(
        nestedProps["\$current_url"]
          ?.jsonPrimitive
          ?.content
          .orEmpty()
          .contains("hide-url"),
      )

      // Generic setupAutoTracking with router
      val router = createMemoryRouter()
      val stop = reg.setupAutoTracking<String>(this, AutoTrackingOptions(router = router))
      router.navigate("/pricing")
      runCurrent()
      assertTrue(seenPages.any { it.path == "/pricing" })
      stop()
    }

  @Test
  fun audioCoreProviderPlayerControlsLoopingCallbacksAndDestroyWork() {
    val reg = Registry()
    assertFalse(reg.hasAudioProvider())
    assertNull(reg.getAudioProvider())
    assertFailsWith<IllegalStateException> { reg.requireAudioProvider() }

    val provider = InMemoryAudioCoreProvider(defaultDurationSeconds = 10.0)
    reg.setAudioProvider(provider)
    assertTrue(reg.hasAudioProvider())
    assertEquals("memory", reg.requireAudioProvider().name)

    var ended = 0
    val progress = mutableListOf<Double>()
    val player =
      provider.createPlayer(
        AudioPlayerOptions(
          src = listOf("a.ogg", "a.mp3"),
          autoplay = true,
          loop = false,
          volume = 0.8f,
          onEnd = { ended++ },
          onProgress = { t, _ -> progress += t },
        ),
      ) as InMemoryAudioPlayerInstance
    assertTrue(player.isPlaying())
    assertEquals(0.8f, player.getVolume())
    player.setVolume(2.5f)
    assertEquals(1f, player.getVolume())
    player.advanceTime(4.0)
    assertEquals(4.0, player.getCurrentTime())
    player.pause()
    assertFalse(player.isPlaying())
    player.play()
    player.advanceTime(7.0)
    assertEquals(1, ended)
    assertFalse(player.isPlaying())
    player.seek(3.0)
    player.stop()
    assertEquals(0.0, player.getCurrentTime())
    player.destroy()
    player.destroy()
    assertFalse(player.isPlaying())
    assertEquals(0f, player.getVolume())
    assertTrue(progress.isNotEmpty())
  }

  @Test
  fun loggerProviderRootContractLevelPropagationForwardingAndRedactionWork() {
    val lines = mutableListOf<String>()
    val provider = ConsoleLoggerProvider(LogLevel.Warn) { lines += it }
    val root = provider.getLogger()
    assertSame(root, provider.getLogger("unregistered"))
    val named = provider.createLogger("api")
    assertSame(named, provider.createLogger("api"))
    assertSame(named, provider.getLogger("api"))

    named.info("suppressed")
    assertEquals(0, lines.size)
    provider.setLevel(LogLevel.Debug)
    assertEquals(LogLevel.Debug, named.getLevel())
    named.debug("visible Basic secret123 \"?api+key=hide\"")
    assertEquals(1, lines.size)
    assertFalse("secret123" in lines.single())
    assertFalse("hide" in lines.single())

    provider.disable()
    assertFalse(provider.isEnabled())
    named.error("muted")
    assertEquals(1, lines.size)
    provider.enable()
    assertTrue(provider.isEnabled())

    val snap = snapshotErrorCredentials(I18nError("err.key", "failed with Bearer tok999"))
    assertEquals("err.key", snap["i18nKey"]?.jsonPrimitive?.content)
    assertFalse("tok999" in snap["message"]?.jsonPrimitive?.content.orEmpty())

    // Forwarding logger follows late provider swap
    val reg = Registry()
    val fwd = reg.forwardingLogger()
    val swapped = mutableListOf<String>()
    reg.setLoggerProvider(ConsoleLoggerProvider(LogLevel.Info) { swapped += it })
    fwd.info("routed")
    assertEquals(1, swapped.size)
  }

  @Test
  fun preferenceStoreOptimisticWritesCrossTabSyncCorruptDecodeAndStorageFacadeWork() =
    runTest {
      val errors = mutableListOf<Exception>()
      val listeners = mutableMapOf<String, MutableList<(String?) -> Unit>>()
      var failWrites = true
      val backing =
        object : Storage, ExternalStorageEvents {
          private val map = mutableMapOf<String, String>()

          override fun get(key: String) = map[key]

          override fun put(
            key: String,
            value: String,
          ) {
            if (failWrites) error("quota exceeded")
            map[key] = value
          }

          override fun remove(key: String) {
            if (failWrites) error("quota exceeded")
            map.remove(key)
          }

          override fun clear() = map.clear()

          override fun keys() = map.keys.toList()

          override fun subscribe(
            key: String,
            listener: (String?) -> Unit,
          ): () -> Unit {
            listeners.getOrPut(key) { mutableListOf() } += listener
            return { listeners[key]?.remove(listener) }
          }

          fun emitExternal(
            key: String,
            value: String?,
          ) {
            if (value == null) map.remove(key) else map[key] = value
            listeners[key]?.toList()?.forEach { it(value) }
          }
        }

      val store = PreferenceStore({ errors += it }) { backing }
      val intPref = Preference("count", Int::toString, String::toInt)
      val seen = mutableListOf<Int?>()
      val unsub = store.subscribe(intPref) { seen += it }

      // Optimistic set publishes value even when backing storage throws
      store.set(intPref, 7)
      assertEquals(7, store.get(intPref))
      assertEquals(1, errors.size)

      // External cross-tab event updates cache & delivers null on corrupt payload without throwing
      backing.emitExternal("count", "not-an-int")
      backing.emitExternal("count", "42")
      assertEquals(listOf(7, null, 42), seen)
      unsub()

      // Facade & TypedStorageProvider
      failWrites = false
      val reg = Registry()
      reg.setStorageProvider(MemoryStorage())
      val prefStore = reg.getPreferenceStore()
      val label = stringPreference("theme")
      reg.storageSet("theme", "dark")
      assertEquals("dark", prefStore.get(label))
      val typed = SyncBackedTypedStorageProvider(reg.getStorageProvider())
      typed.set("num", 99, Int::toString)
      assertEquals(99, typed.get("num", String::toInt))
    }

  @Test
  fun queriesKeepPreviousDataAliasesWhenIdleAndPrefetchFacadeWork() =
    runTest {
      val reg = Registry()
      reg.setQueryProvider(MemoryQueries)
      reg.configureQueryClient(QueryConfig(staleTime = 500L, gcTime = 2_000L))
      val client = reg.getQueryClient(this)

      val k1 = QueryKey<String>("items", "1")
      val k2 = QueryKey<String>("items", "2")
      val first = client.fetch(QueryOptions(key = k1, principal = "u1", keepPreviousData = true) { "page-1" })
      assertEquals("page-1", first)

      // Missing principal with keepPreviousData fails fast
      assertFailsWith<IllegalArgumentException> {
        client.fetch(QueryOptions(key = k2, keepPreviousData = true) { "page-2" })
      }

      val states = mutableListOf<QueryState<String>>()
      val unsub =
        client.subscribe(QueryOptions(key = k2, principal = "u1", keepPreviousData = true) { "page-2" }) {
          states += it
        }
      assertTrue(states.any { it.isPreviousData && it.data == "page-1" })
      runCurrent()
      assertEquals("page-2", client.get(k2))
      assertFalse(client.state(k2).isPreviousData)
      unsub()

      // whenIdle & prefetchQuery
      var idleRan = false
      val cancelIdle = whenIdle(this, delayMs = 20L) { idleRan = true }
      advanceTimeBy(25L)
      runCurrent()
      assertTrue(idleRan)
      cancelIdle()

      assertFalse(reg.prefetchQuery(this, QueryOptions(QueryKey("skip")) { "x" }, saveData = true))
      assertTrue(reg.prefetchQuery(this, QueryOptions(QueryKey("go")) { "y" }, saveData = false, effectiveType = "4g"))
      runCurrent()
      assertEquals("y", client.get(QueryKey<String>("go")))
      reg.resetQueryClient()
    }

  @Test
  fun routingQueryHashOnlyNonExactParamsConsumedParamListRouteSignInRedirectAndLinksWork() =
    runTest {
      val nav =
        createMemoryRouter(
          entries = listOf("/docs/intro"),
          routes = listOf(RouteDefinition("/docs/:slug", name = "doc", exact = false, meta = mapOf("section" to "help"))),
        )
      assertEquals("intro", nav.getParams()["slug"])
      val key1 = nav.getLocation().key

      // Query-only & hash-only preserve pathname
      assertEquals("/docs/intro?tab=2", nav.createHref("?tab=2"))
      assertEquals("/docs/intro#sec", nav.createHref("#sec"))
      nav.navigate("?tab=2")
      assertEquals("/docs/intro?tab=2", nav.getLocation().url)
      assertNotEquals(key1, nav.getLocation().key)
      nav.navigate("#sec")
      assertEquals("/docs/intro#sec", nav.getLocation().url)
      nav.back()
      nav.back()
      assertEquals(key1, nav.getLocation().key)

      // History state round-trip
      val wrapped = toHistoryStateRecord("hello")
      assertNotNull(wrapped)
      assertEquals("hello", fromHistoryStateRecord(wrapped))

      // Consumed search param strips one-time token and retains per entry
      nav.navigate("/verify?invite=secret123&keep=1")
      val invite = createConsumedSearchParam(nav, "invite")
      invite.consumeCurrent()
      assertEquals("secret123", invite.get())
      assertNull(nav.getQueryParam("invite"))
      assertEquals("1", nav.getQueryParam("keep"))

      // List route resolution & auth redirect
      val listConfig =
        ListRouteConfig(
          views =
            listOf(
              ListRouteView("all", "/articles"),
              ListRouteView("feed", "/articles", query = mapOf("tab" to "feed"), requiresAuth = true),
            ),
          filterParams = setOf("tag"),
        )
      val resolved = resolveListRoute(parseLocation("/articles?tab=feed&tag=kotlin&page=3"), listConfig, AuthStatus.Unauthenticated)
      assertEquals("feed", resolved.viewId)
      assertEquals(3, resolved.page)
      assertEquals("kotlin", resolved.filters["tag"])
      assertFalse(resolved.ready)
      assertNotNull(resolved.redirectTo)
      assertEquals(
        "/articles?tab=feed&tag=kotlin&page=2",
        buildListRouteHref(
          listConfig,
          "feed",
          page = 2,
          filters =
            mapOf("tag" to "kotlin"),
        ),
      )

      // Sign-in redirect on credential-free GET 401 when unauthenticated
      val http =
        createFetchClient(
          executor = { RawHttpResponse(401, "Unauthorized", bodyText = """{"error":"login required"}""") },
        )
      nav.navigate("/private-feed")
      val stopWatch = redirectSignedOutRejections(this, nav, http, { AuthStatus.Unauthenticated })
      assertFailsWith<HttpError> { http.get("/api/feed") }
      runCurrent()
      assertEquals("/login", nav.getLocation().pathname)
      stopWatch()

      // followRouterLink same-location auto-replace
      val beforeLenKey = nav.getLocation().key
      followRouterLink(nav, "/login")
      assertEquals("/login", nav.getLocation().pathname)
      assertNotEquals(beforeLenKey, nav.getLocation().key)
      assertTrue(isRouterLinkClick(AnchorClickEvent("/about")))
      assertFalse(isRouterLinkClick(AnchorClickEvent("https://external.test"), currentOrigin = "https://app.test"))
    }
}
