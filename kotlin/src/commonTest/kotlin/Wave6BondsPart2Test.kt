@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule

import androidx.compose.ui.unit.IntSize
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class Wave6BondsPart2Test {
  // 25. @molecule/app-local-database-sqlite-wasm
  @Test
  fun test25LocalDatabaseSqliteWasmBond() =
    runTest {
      assertEquals("molecule", validateSqliteNamespace("molecule"))
      assertFailsWith<LocalDbError> { validateSqliteNamespace("BAD SPACE!") }
      assertEquals("app_db", sqliteStorageKey("app_db"))
      assertTrue(sqliteStorageKey("MyApp").startsWith("x-"))
      assertTrue(sqliteStorageKey("x-prefixed").startsWith("x-"))

      val names = databaseNamesFor("molecule", "notes")
      assertEquals("/molecule/notes/sqlite", names.opfsSqliteDir)
      assertEquals("sahpool-molecule-notes", names.opfsVfs)
      assertEquals("molecule:notes:sqlite", names.idbSqlite)
      assertEquals("molecule:notes:owner", names.ownerLock)

      // Backend fallback + supersede = false retains stale IndexedDB copy & reports it.
      val idbBlocked =
        createSqliteWasmTestProvider(
          simulation = SqliteWasmSimulation(opfsBlocked = true, indexedDbBlocked = false),
        )
      val idbDb = idbBlocked.open(OpenLocalDatabaseOptions("fallback"))
      assertEquals("indexeddb", idbDb.info().backend)
      idbDb.close()

      val nonSupersede = createSqliteWasmTestProvider(supersede = false)
      nonSupersede.seedPriorIndexedDbCopy("docs")
      val owner =
        nonSupersede.open(
          OpenLocalDatabaseOptions(
            name = "docs",
            migrations = listOf(LocalDbMigration(1, "init", "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)")),
          ),
        )
      assertEquals("owner", owner.info().role)
      assertEquals(listOf("indexeddb"), owner.info().supersededBackends)
      assertTrue(nonSupersede.hasIndexedDbCopy("docs"))

      // Multi-tab follower joins over control protocol and shares state.
      val follower = nonSupersede.open(OpenLocalDatabaseOptions("docs"))
      assertEquals("follower", follower.info().role)
      assertTrue(nonSupersede.controlLog.any { it is SqliteWasmControlMessage.Who })
      assertTrue(nonSupersede.controlLog.any { it is SqliteWasmControlMessage.Join })

      owner.exec("INSERT INTO notes (id, body) VALUES (?, ?)", "1", "hello")
      assertEquals(1, follower.query("SELECT * FROM notes").size)

      // Atomic execMany outside transaction rolls back on failure.
      assertFailsWith<LocalDbError> {
        owner.execMany("INSERT INTO notes (id, body) VALUES (?, ?)", listOf(listOf("2", "ok"), listOf("1", "dup")))
      }
      assertEquals(1, owner.query("SELECT * FROM notes").size)

      // Destroy broadcasts BEFORE releasing owner Web Lock and notifies followers.
      val followerEvents = mutableListOf<LocalDatabaseEvent>()
      follower.subscribe { followerEvents += it }
      owner.destroy()
      assertTrue(nonSupersede.wasDestroyBroadcastBeforeLockRelease("docs"))
      assertEquals(listOf(LocalDatabaseEvent.Destroyed), followerEvents)
      assertFalse(nonSupersede.isOwnerLockHeld("docs"))

      val probe = nonSupersede.probe()
      assertEquals(SqliteWasmBackend.Opfs, probe.backend)
      assertTrue(probe.fts5)
      assertTrue(nonSupersede.requestPersistence())
      assertTrue(nonSupersede.estimate().quotaBytes > 0L)
    }

  // 26. @molecule/app-maps-leaflet
  @Test
  fun test26MapsLeafletBond() {
    assertEquals("leaflet", leafletMapProvider.getName())
    assertFalse(leafletMapProvider.requiresApiKey)
    val osm = leafletMapProvider.getStyles().single()
    assertEquals("osm", osm.id)
    assertEquals(19, osm.maxZoom)
    assertTrue(osm.url.contains("openstreetmap.org"))

    val icon = createLeafletDefaultIcon("#ff0000")
    assertEquals(26 to 38, icon.iconSize)
    assertEquals(13 to 38, icon.iconAnchor)
    assertEquals(0 to -34, icon.popupAnchor)
    assertTrue(icon.html.contains("#ff0000"))

    val map = leafletMapProvider.createMap(Viewport(GeoPoint(37.7749, -122.4194), 12.0))
    map.resize(IntSize(800, 600))
    val clicked = mutableListOf<String>()
    map.onMarkerClick("hq") { clicked += it.id }
    map.addMarker(MapPin("hq", Marker(GeoPoint(37.7749, -122.4194), "HQ"), popup = "San Francisco"))
    map.select("hq")
    assertEquals(listOf("hq"), clicked)
    assertEquals("San Francisco", map.popup?.popup)

    assertFailsWith<UnsupportedOperationException> {
      leafletMapProvider.getSnapshot(map)
    }
    map.destroy()
  }

  // 27. @molecule/app-markdown-marked
  @Test
  fun test27MarkdownMarkedBond() {
    val provider = createMarkedProvider(MarkedConfig(sanitize = true, gfm = true, linkTarget = "_blank"))
    assertEquals("marked", provider.name)

    // Custom components are unsupported and throw localized I18nError.
    val compErr =
      assertFailsWith<I18nError> {
        provider.renderMarked("hi", MarkedRenderOptions(components = mapOf("a" to "custom")))
      }
    assertEquals("markdown.components.unsupported", compErr.i18nKey)

    val md =
      """
      # Hello World
      # Hello World

      Visit [Docs](https://molecule.dev) and [Evil](javascript:alert(1))[^1].
      <script>alert(1)</script>

      - [x] Done task
      - [ ] Open task

      ```kotlin
      val x = 1
      ```

      [^1]: Footnote detail
      """.trimIndent()
    val rendered =
      provider.renderMarked(
        md,
        MarkedRenderOptions(elementAttributes = mapOf("code" to mapOf("class" to "mol-code"))),
      )
    assertEquals(listOf("hello-world", "hello-world-2"), rendered.toc.map { it.id })
    assertTrue(rendered.html.contains("rel=\"noopener noreferrer\""))
    assertFalse(rendered.html.contains("javascript:alert"))
    assertTrue(rendered.html.contains("&lt;script&gt;"))
    assertTrue(rendered.html.contains("class=\"language-kotlin mol-code\""))
    assertTrue(rendered.html.contains("data-footnotes"))
    assertTrue(rendered.html.contains("data-footnote-ref"))
    assertTrue(rendered.html.contains("data-footnote-backref"))
    assertTrue(rendered.html.contains("""type="checkbox" checked disabled"""))

    // Refused URLs (javascript:/vbscript:) remain blocked even when sanitize = false.
    val unsanitized = provider.renderMarked("[bad](javascript:void(0))", MarkedRenderOptions(sanitize = false))
    assertFalse(unsanitized.html.contains("javascript:"))
  }

  // 28. @molecule/app-markdown-react-markdown
  @Test
  fun test28MarkdownReactMarkdownBond() {
    val invalidProvider =
      createReactMarkdownProvider(
        ReactMarkdownConfig(components = mapOf("script" to { inner, _ -> inner })),
      )
    val err = assertFailsWith<I18nError> { invalidProvider.render("hello") }
    assertEquals("markdown.components.invalid", err.i18nKey)

    // allowedElements takes precedence over disallowedElements + custom component overrides.
    val provider =
      createReactMarkdownProvider(
        ReactMarkdownConfig(
          allowedElements = setOf("p", "strong", "h1"),
          disallowedElements = setOf("strong"),
          components = mapOf("strong" to { inner, _ -> "<b class=\"custom\">$inner</b>" }),
        ),
      )
    assertEquals("react-markdown", provider.name)
    val rendered = provider.render("# Title\n\n## Hidden\n\nHello **world** *italics*")
    assertTrue(rendered.html.contains("""<b class="custom">world</b>"""))
    assertFalse(rendered.html.contains("<em>"))
    assertEquals(listOf("title"), rendered.toc.map { it.id })
  }

  // 29. @molecule/app-query-tanstack
  @Test
  fun test29QueryTanStackBond() =
    runTest {
      val provider = TanStackQueryProvider(TanStackQueryConfig(staleTime = 60_000L, gcTime = 120_000L))
      assertEquals("tanstack", provider.name)
      val client = provider.createClient(this) as TanStackQueryClient

      val key = QueryKey<String>("users", "1")
      val gate = CompletableDeferred<String>()
      val states = mutableListOf<QueryState<String>>()
      val unsub =
        client.subscribe(
          QueryOptions(
            key = key,
            normalize = { it.trim().uppercase() },
            load = { gate.await() },
          ),
        ) { states += it }
      runCurrent()
      assertTrue(states.isNotEmpty())

      // Race guard: set() cancels in-flight fetch BEFORE setting data, applying normalizer.
      client.set(key, "  alice  ")
      assertEquals("ALICE", client.get(key))
      assertEquals(1, client.cancelledFetches)
      gate.complete("stale-overwrite")
      runCurrent()
      assertEquals("ALICE", client.get(key))

      // Prefix invalidation marks stale without immediately refetching.
      client.invalidate(QueryKey<Any>("users"))
      val fetched = client.fetch(QueryOptions(key = key, normalize = { it.trim().uppercase() }) { "  bob  " })
      assertEquals("BOB", fetched)

      unsub()
      client.clear()
      assertNull(client.get(key))
    }

  // 30. @molecule/app-realtime-socketio
  @Test
  fun test30RealtimeSocketioBond() =
    runTest {
      // Engine.IO & Socket.IO v4 packet round-trip.
      val eio = encodeEngineIoPacket(EngineIoPacket(EngineIoPacketType.Ping, ""))
      assertEquals("2", eio)
      assertEquals(EngineIoPacketType.Ping, decodeEngineIoPacket(eio).type)

      val sio =
        encodeSocketIoPacket(
          SocketIoPacket(
            type = SocketIoPacketType.Event,
            namespace = "/chat",
            id = 7,
            data = JsonArray(listOf(JsonPrimitive("msg"), JsonPrimitive("hi"))),
          ),
        )
      val decoded = decodeSocketIoPacket(sio)
      assertEquals(SocketIoPacketType.Event, decoded.type)
      assertEquals("/chat", decoded.namespace)
      assertEquals(7, decoded.id)

      val provider = SocketioRealtimeProvider(SocketioConfig(bufferEvents = true, maxBufferSize = 2))
      assertEquals("socketio", provider.name)
      val conn = provider.connect("/", RealtimeConnectionOptions(autoReconnect = true)) as SocketioRealtimeConnection
      assertTrue(conn.isSameOrigin())
      assertEquals(RealtimeConnectionState.Connecting, conn.getState())

      // Offline FIFO buffering caps at maxBufferSize (2).
      conn.send("e1", JsonPrimitive(1))
      conn.send("e2", JsonPrimitive(2))
      conn.send("e3", JsonPrimitive(3))
      assertEquals(2, conn.bufferedEvents().size)

      // Reserved molecule:* events are NEVER dispatched to app on() handlers.
      val appReceived = mutableListOf<String>()
      conn.on("molecule:joined") { appReceived += "reserved" }
      conn.on("chat") { appReceived += it?.jsonPrimitive?.content.orEmpty() }

      val presenceRooms = mutableListOf<Pair<String, Int>>()
      conn.onPresenceChange { members, room -> presenceRooms += room to members.size }

      conn.handleConnect(recovered = true)
      assertTrue(conn.wasRecovered())
      assertTrue(conn.bufferedEvents().isEmpty())

      val joinJob = launch { conn.joinRoom("room-1") }
      runCurrent()
      conn.handleServerEvent(SocketioRealtimeConnection.EVENT_JOINED, buildJsonObject { put("room", "room-1") })
      joinJob.join()
      assertTrue("room-1" in conn.confirmedRooms())

      conn.handleServerEvent(
        SocketioRealtimeConnection.EVENT_PRESENCE,
        buildJsonObject {
          put("room", "room-1")
          put("presence", JsonArray(listOf(buildJsonObject { put("clientId", "c1") })))
        },
      )
      assertEquals(listOf("room-1" to 1), presenceRooms)

      conn.handleServerEvent("chat", JsonPrimitive("hello"))
      assertEquals(listOf("hello"), appReceived)

      // Non-terminal disconnect -> Reconnecting; reconnect_failed -> Disconnected.
      conn.handleDisconnect("transport close")
      assertEquals(RealtimeConnectionState.Reconnecting, conn.getState())
      conn.handleReconnectFailed()
      assertEquals(RealtimeConnectionState.Disconnected, conn.getState())
      conn.disconnect()
    }

  // 31. @molecule/app-rich-text-quill
  @Test
  fun test31RichTextQuillBond() {
    val provider = QuillRichTextProvider(QuillOptions(theme = "snow", toolbarPreset = "standard", domAvailable = true))
    assertEquals("quill", provider.name)
    assertTrue(setOf("minimal", "standard", "full").all { it in provider.getToolbarPresets() })
    assertTrue(toolbarConfigToQuill(quillToolbars.getValue("minimal")).isNotEmpty())

    // XSS sanitization on htmlToValue and HTML-escaping on textToValue.
    val clean = provider.htmlToValue("<p>Safe</p><script>evil()</script><a href=\"javascript:alert(1)\">x</a>")
    assertFalse(clean.html.contains("<script>"))
    assertFalse(clean.html.contains("javascript:"))
    val escaped = provider.textToValue("<b>raw</b>")
    assertEquals("<b>raw</b>", escaped.text)
    assertTrue(escaped.html.contains("&lt;b&gt;"))

    // Fail-closed when DOM unavailable (SSR).
    val ssrProvider = QuillRichTextProvider(QuillOptions(domAvailable = false))
    assertEquals("", ssrProvider.htmlToValue("<p>Hello</p>").html)

    // Destroy cleans sibling toolbar and container.
    val editor = provider.createEditor(RichTextEditorOptions()) as QuillRichTextEditor
    assertTrue(editor.toolbarAttached)
    editor.setValue(RichTextValue("hi", "<p>Hi</p><script>bad()</script>"))
    assertFalse(editor.getValue().html.contains("<script>"))
    editor.destroy()
    assertTrue(editor.isDestroyed)
    assertFalse(editor.toolbarAttached)
    assertTrue(editor.siblingToolbarRemoved)
    assertTrue(editor.containerCleared)
  }

  // 32. @molecule/app-tour-shepherd
  @Test
  fun test32TourShepherdBond() =
    runTest {
      val provider = ShepherdTourProvider(ShepherdConfig(overlay = true, showButtons = true))
      assertEquals("shepherd", provider.name)
      var completed = 0
      val gate = CompletableDeferred<Unit>()
      val tour =
        provider.createTour(
          TourOptions(
            steps =
              listOf(
                TourStep("#step1", "Welcome", "First step", Placement.Bottom, beforeShow = { gate.await() }),
                TourStep("#step2", "Finish", "Last step", Placement.Top),
              ),
            onComplete = { completed++ },
          ),
        ) as ShepherdTour

      val descriptors = tour.stepDescriptors()
      assertEquals(listOf("step-0", "step-1"), descriptors.map { it.id })
      assertEquals(listOf("next"), descriptors[0].buttons.map { it.action })
      assertEquals(listOf("back", "complete"), descriptors[1].buttons.map { it.action })

      // start() sets active = true & index = 0 synchronously before awaiting beforeShow.
      val startJob = launch { tour.start() }
      runCurrent()
      assertTrue(tour.active)
      assertEquals(0, tour.index)
      gate.complete(Unit)
      startJob.join()

      tour.next()
      assertEquals(1, tour.index)
      // next() on last step is a no-op; must call complete().
      tour.next()
      assertEquals(1, tour.index)
      assertTrue(tour.active)

      tour.complete()
      assertFalse(tour.active)
      assertEquals(1, completed)
    }

  // 33. @molecule/app-virtual-scroll-tanstack
  @Test
  fun test33VirtualScrollTanStackBond() =
    runTest {
      val provider = TanStackVirtualScrollProvider(TanStackVirtualConfig(isScrollingResetDelay = 150L))
      assertEquals("tanstack", provider.name)
      assertEquals("42", provider.normalizeItemKey(42L))

      var onChangeCalls = 0
      val virtualizer =
        provider.createMountedVirtualizer(
          viewport = 200,
          configuration =
            VirtualScrollOptions(
              count = 50,
              estimateSize = { 40 },
              overscan = 1,
              onChange = { onChangeCalls++ },
            ),
          onInitialMount = { v ->
            // Re-entrant mutations during mount coalesce into a single post-mount onChange.
            v.resizeItem(0, 60)
            v.resizeItem(1, 50)
          },
        )
      assertEquals(1, onChangeCalls)
      assertEquals(60 + 50 + 48 * 40, virtualizer.totalSize)
      assertTrue(virtualizer.getVirtualItems().isNotEmpty())

      virtualizer.scrollToOffset(200)
      assertEquals(200, virtualizer.offset)
      virtualizer.setCount(10)
      assertEquals(10, virtualizer.configuration.count)
      virtualizer.destroy()
      assertTrue(virtualizer.getVirtualItems().isEmpty())
    }

  // 34. @molecule/app-routing-react-router
  @Test
  fun test34RoutingReactRouterBond() =
    runTest {
      val reg = Registry()
      val adapter = createReactRouter(ReactRouterOptions(mode = ReactRouterMode.Memory, initialEntries = listOf("/home")), reg)
      assertTrue(reg.isBonded(navigationKey))
      assertEquals("/home", adapter.committedLocation.pathname)

      assertTrue(adapter.navigate("/settings?tab=billing"))
      assertEquals("/settings", adapter.committedLocation.pathname)
      assertEquals("billing", adapter.getQueryParam("tab"))
      assertEquals(1, adapter.syncCommitCount)

      // Static mode ignores imperative navigation.
      val staticRouter = createReactRouter(ReactRouterOptions(mode = ReactRouterMode.Static, initialEntries = listOf("/ssr")))
      assertFalse(staticRouter.navigate("/other"))
      assertEquals("/ssr", staticRouter.getLocation().pathname)
      adapter.destroy()
      staticRouter.destroy()
    }

  // 35. @molecule/app-routing-next
  @Test
  fun test35RoutingNextBond() =
    runTest {
      val guard =
        createMiddlewareGuard(
          listOf(
            MiddlewareRule("/admin/*") { req ->
              if (req.cookies["session"] == "valid") MiddlewareCheckOutcome.Allow else MiddlewareCheckOutcome.RedirectTo("/login")
            },
            MiddlewareRule("/forbidden") { MiddlewareCheckOutcome.Deny },
          ),
        )
      assertEquals(MiddlewareResult.Redirect("/login"), guard(MiddlewareRequest("/admin/users", "/admin/users")))
      assertEquals(
        MiddlewareResult.Continue,
        guard(MiddlewareRequest("/admin/users", "/admin/users", cookies = mapOf("session" to "valid"))),
      )
      assertEquals(MiddlewareResult.Redirect("/"), guard(MiddlewareRequest("/forbidden", "/forbidden")))

      val next = NextRouterAdapter(NextRouterOptions(initialEntries = listOf("/app/docs/a/b"), basePath = "/app"))
      assertEquals("/docs/a/b", next.getLocation().pathname)
      assertEquals(mapOf("slug" to listOf("a", "b")), next.matchNextParams("/docs/[...slug]"))
      assertEquals(mapOf("slug" to emptyList()), next.matchNextParams("/docs/[[...slug]]", "/docs"))

      val beforeKey = next.getLocation().key
      val refreshed = next.refresh()
      assertEquals(beforeKey, refreshed.key)
      assertEquals(1, next.refreshCount)
      next.destroy()
    }

  // 36. @molecule/app-routing-react-navigation
  @Test
  fun test36RoutingReactNavigationBond() =
    runTest {
      val navTheme = toNavigationTheme(darkTheme)
      assertTrue(navTheme.dark)
      assertEquals(darkTheme.colors.surface, navTheme.colors.card)
      assertEquals(darkTheme.colors.error, navTheme.colors.notification)

      val screens = mapOf("Profile" to "/users/:id", "Home" to "/")
      val resolved = resolveScreenFromPath("/users/42", screens)
      assertEquals(ResolvedScreen("Profile", mapOf("id" to "42")), resolved)
      assertEquals("/users/42", resolvePathFromScreen("Profile", mapOf("id" to "42"), screens))
      assertFailsWith<I18nError> { resolvePathFromScreen("Profile", emptyMap(), screens) }

      val s1 = RnNavigationSnapshot("k1", listOf(RnNavigatorStack(listOf("k1"), 0)), setOf("k1"))
      val s2 = RnNavigationSnapshot("k2", listOf(RnNavigatorStack(listOf("k1", "k2"), 1)), setOf("k1", "k2"))
      val s3 = RnNavigationSnapshot("k3", listOf(RnNavigatorStack(listOf("k1", "k3"), 1)), setOf("k1", "k3"))
      assertEquals(NavigationAction.Push, classifyReactNavigationAction(s1, s2))
      assertEquals(NavigationAction.Replace, classifyReactNavigationAction(s2, s3))
      assertEquals(NavigationAction.Pop, classifyReactNavigationAction(s3, s1))

      val adapter = ReactNavigationAdapter(screens = screens, hasNavigationRef = false)
      val noRefErr = assertFailsWith<I18nError> { adapter.navigate("/users/42") }
      assertEquals("routing.error.noNavigationRef", noRefErr.i18nKey)
      adapter.hasNavigationRef = true
      assertTrue(adapter.navigate("/users/42"))
      adapter.forward() // intentional no-op
      adapter.go(-1)
      assertEquals("/", adapter.getLocation().pathname)
      adapter.destroy()
    }

  // 37. @molecule/app-routing-angular-router
  @Test
  fun test37RoutingAngularRouterBond() =
    runTest {
      val stripped =
        stripAngularHistoryState(
          mapOf(
            "navigationId" to 3,
            ANGULAR_MOLECULE_KEY to "k1",
            "\u0275internal" to true,
            "tab" to "info",
          ),
        )
      assertEquals(mapOf("tab" to "info"), stripped)

      val angular = AngularRouterAdapter(initialEntries = listOf("/items"), onSameUrlNavigationReload = true)
      assertTrue(angular.navigate("/items", NavigateOptions(state = mapOf("navigationId" to 9, "filter" to "open"))))
      assertEquals(1, angular.reloadCount)
      assertNotNull(angular.rawHistoryState[ANGULAR_MOLECULE_KEY])

      val popped = angular.simulatePopState("/items", mapOf(ANGULAR_MOLECULE_KEY to "pop-key", "navigationId" to 12, "x" to 1))
      assertEquals("pop-key", popped.key)
      angular.destroy()
    }

  // 38. @molecule/app-routing-vue-router
  @Test
  fun test38RoutingVueRouterBond() =
    runTest {
      val vue =
        VueRouterAdapter(
          initialEntries = listOf("/"),
          routes =
            listOf(
              RouteDefinition("/", name = "home", meta = mapOf("title" to "Home")),
              RouteDefinition("/projects/:id", name = "project", meta = mapOf("requiresAuth" to true)),
            ),
        )
      assertEquals("Home", vue.currentRouteMeta()["title"])
      assertTrue(vue.navigateTo("project", mapOf("id" to "99")))
      assertEquals("/projects/99", vue.getLocation().pathname)
      assertEquals("99", vue.getParams()["id"])
      assertEquals(true, vue.currentRouteMeta()["requiresAuth"])
      vue.destroy()
    }

  // 39. @molecule/app-routing-solid-router
  @Test
  fun test39RoutingSolidRouterBond() =
    runTest {
      assertEquals(mapOf("keep" to 1), stripSolidHistoryState(mapOf("_depth" to 2, "keep" to 1)))
      val solid =
        SolidRouterAdapter(
          initialEntries = listOf("/"),
          routes = listOf(RouteDefinition("/docs/:slug")),
        )
      val seenKeys = mutableListOf<String>()
      solid.subscribe { loc, _ -> seenKeys += loc.key }
      solid.stagePendingEntry("staged-key", mapOf("_depth" to 1, "from" to "nav"))
      assertTrue(solid.navigate("/docs/hello%20world"))
      assertEquals(listOf("staged-key"), seenKeys)
      assertEquals("hello world", solid.decodeRawParams(mapOf("slug" to "hello%20world"))["slug"])
      solid.destroy()
    }

  // 40. @molecule/app-routing-sveltekit
  @Test
  fun test40RoutingSvelteKitBond() =
    runTest {
      val rawState =
        mapOf<String, Any?>(
          "sveltekit:metadata" to mapOf("historyIndex" to 4, "navigationIndex" to 7),
          "sveltekit:scroll" to 120,
          "page" to "settings",
        )
      assertEquals(mapOf("page" to "settings"), stripSvelteKitState(rawState))
      assertEquals(SvelteKitMetadata(4, 7), readSvelteKitMetadata(rawState))

      val kit = SvelteKitRouterAdapter(isServer = false)
      assertFalse(kit.handleKitNavigation("enter", "/ignored", rawState))
      assertTrue(kit.handleKitNavigation("link", "/settings", rawState))
      assertEquals(SvelteKitMetadata(4, 7), kit.lastMetadata)
      assertEquals("/settings", kit.getLocation().pathname)

      val ssrKit = SvelteKitRouterAdapter(isServer = true)
      val ssrErr = assertFailsWith<I18nError> { ssrKit.go(-1) }
      assertEquals("routing.error.ssrNavigation", ssrErr.i18nKey)
      kit.destroy()
      ssrKit.destroy()
    }

  // 41. @molecule/app-state-jotai
  @Test
  fun test41StateJotaiBond() =
    runTest {
      val provider = createJotaiStateProvider()
      assertEquals("jotai", provider.name)

      val countAtom = provider.createAtom(2)
      val doubled = provider.createDerivedAtom(listOf(countAtom)) { countAtom.get() * 2 }
      val derivedHistory = mutableListOf<Int>()
      doubled.subscribe { derivedHistory += it }
      val writable = provider.createWritableAtom(listOf(countAtom), { countAtom.get() }) { delta: Int -> countAtom.update { it + delta } }
      writable.write(3)
      assertEquals(5, writable.get())
      assertEquals(10, doubled.get())
      assertEquals(listOf(10), derivedHistory)

      val storage = MemoryStorage().apply { put("theme", "dark") }
      val persisted = provider.createPersistentAtom("theme", "light", storage, { it }, { it })
      assertEquals("dark", persisted.get())
      persisted.set("solarized")
      assertEquals("solarized", storage.get("theme"))

      val family = provider.createAtomFamily<String, Int> { provider.createAtom(0) }
      family("a").set(7)
      assertEquals(7, family("a").get())
      assertEquals(1, family.size)

      val combined = combineJotaiAtoms(mapOf("c" to countAtom))
      assertEquals(mapOf("c" to 5), combined.get())

      val asyncAtom = JotaiAsyncAtom { "loaded-value" }
      assertEquals("loaded-value", asyncAtom.resolve())
      assertEquals("loaded-value", asyncAtom.state.data)
      assertFalse(asyncAtom.state.loading)

      // Store listener receives (state, state) per Jotai invariant + middleware runs right-to-left.
      val pairs = mutableListOf<Pair<Int, Int>>()
      val store = provider.createStore(JotaiStoreConfig(initial = 1, middleware = listOf(loggerMiddleware { _, _ -> })))
      store.subscribe { cur, prev -> pairs += cur to prev }
      store.value = 9
      assertEquals(listOf(9 to 9), pairs)

      doubled.destroy()
      writable.destroy()
      combined.destroy()
      store.destroy()
    }

  // 42. @molecule/app-state-redux
  @Test
  fun test42StateReduxBond() =
    runTest {
      val provider = createReduxStateProvider()
      assertEquals("redux", provider.name)

      val counterSlice =
        ReduxSlice(
          name = "counter",
          initialState = 0,
          reducers =
            mapOf(
              "inc" to { state, payload -> state + ((payload as? Int) ?: 1) },
              "noop" to { state, _ -> state },
            ),
        )
      val store =
        provider.createStore(
          ReduxStoreConfig(
            initial = 0,
            name = "counter",
            reducer = { s, a -> counterSlice.reduce(s, a) },
          ),
        )
      val events = mutableListOf<Pair<Int, Int>>()
      store.subscribe { cur, prev -> events += cur to prev }

      store.dispatch(counterSlice.action("inc", 3))
      // PrevState diff suppression: no-op action does NOT notify listeners.
      store.dispatch(counterSlice.action("noop"))
      assertEquals(listOf(3 to 0), events)

      // Shallow memoized selector skips recomputation on equal input.
      val selector = ReduxSelector<Map<String, Int>, Int> { m -> (m["n"] ?: 0) * 10 }
      assertEquals(20, selector(mapOf("n" to 2)))
      assertEquals(20, selector(mapOf("n" to 2)))
      assertEquals(1, selector.recomputeCount)

      // Async action emits pending -> fulfilled / rejected (with abort).
      val statuses = mutableListOf<ReduxAsyncStatus>()
      val fetchUser = ReduxAsyncAction<String, String>("users/fetch") { id, _ -> "User-$id" }
      val ok = fetchUser.execute("7") { statuses += it.status }
      assertEquals(ReduxAsyncStatus.Fulfilled, ok.status)
      assertEquals("User-7", ok.payload)
      assertEquals(listOf(ReduxAsyncStatus.Pending, ReduxAsyncStatus.Fulfilled), statuses)
      val aborted = fetchUser.execute("8", isAborted = { true })
      assertEquals(ReduxAsyncStatus.Rejected, aborted.status)
      assertTrue(aborted.aborted)

      // destroy() resets state & reducer to initialState.
      store.destroy()
      assertEquals(0, store.value)
      store.dispatch(counterSlice.action("inc", 5))
      assertEquals(0, store.value)
      assertEquals(1, events.size)
    }

  // 43. @molecule/app-state-zustand
  @Test
  fun test43StateZustandBond() {
    data class AppState(
      val count: Int,
      val ephemeral: String = "",
    )

    val provider = createZustandStateProvider()
    assertEquals("zustand", provider.name)
    val storage = MemoryStorage().apply { put("app-store", "5") }

    val store =
      provider.createStore(
        ZustandStoreConfig(
          initial = AppState(count = 0, ephemeral = "init"),
          persist =
            ZustandPersistOptions(
              name = "app-store",
              storage = storage,
              encode = { it.count.toString() },
              decode = { AppState(count = it.toInt()) },
              partialize = { it.copy(ephemeral = "") },
              merge = { persisted, initial -> initial.copy(count = persisted.count) },
            ),
        ),
      )
    assertEquals(AppState(count = 5, ephemeral = "init"), store.value)

    val countSelector = createZustandSelector<AppState, Int>({ it.count })
    val countChanges = mutableListOf<Pair<Int, Int>>()
    store.subscribeWithSelector(countSelector) { cur, prev -> countChanges += cur to prev }

    // Changing only ephemeral field does NOT trigger countSelector listener.
    store.value = store.value.copy(ephemeral = "temp")
    assertTrue(countChanges.isEmpty())

    store.value = store.value.copy(count = 8)
    assertEquals(listOf(8 to 5), countChanges)
    assertEquals("8", storage.get("app-store"))
    store.destroy()
  }

  // 44. @molecule/app-storage-async-storage
  @Test
  fun test44StorageAsyncStorageBond() =
    runTest {
      // Missing driver throws localized I18nError.
      val unavailable = createAsyncStorageBondProvider(driver = null)
      assertFailsWith<I18nError> { unavailable.keys() }

      val driver = InMemoryAsyncStorageDriver()
      driver.putRaw("foreign:keep", "\"yes\"")
      driver.putRaw("app:corrupt", "{bad-json")

      val warnings = mutableListOf<String>()
      val store =
        createAsyncStorageBondProvider(
          config = AsyncStorageConfig(prefix = "app:", onWarn = { warnings += it }),
          driver = driver,
        )
      assertEquals("async-storage", store.name)

      store.setMany(mapOf("a" to 1, "b" to 2)) { it.toString() }
      assertEquals(1, driver.multiSetCalls)
      assertEquals(setOf("corrupt", "a", "b"), store.keys().toSet())

      // Single corrupt entry resolves to null without failing getMany batch.
      val batch = store.getMany(listOf("a", "corrupt", "missing")) { Json.parseToJsonElement(it).jsonPrimitive.content }
      assertEquals("1", batch["a"])
      assertNull(batch["corrupt"])
      assertNull(batch["missing"])
      assertEquals(1, driver.multiGetCalls)
      assertTrue(warnings.isNotEmpty())

      // Prefixed clear removes ONLY prefixed keys via multiRemove.
      store.clear()
      assertEquals(1, driver.multiRemoveCalls)
      assertEquals(0, driver.clearCalls)
      assertTrue(store.keys().isEmpty())
      assertEquals("\"yes\"", driver.snapshotRaw()["foreign:keep"])
    }

  // 45. @molecule/app-storage-capacitor
  @Test
  fun test45StorageCapacitorBond() =
    runTest {
      // Neither plugin nor webFallback throws localized I18nError.
      val missing = createCapacitorStorageBondProvider(plugin = null, webFallback = null)
      assertFailsWith<I18nError> { missing.keys() }

      // Native plugin: group configured lazily ONCE, StorageCodec priority before JSON, corrupt -> null.
      val plugin = InMemoryCapacitorPreferencesDriver()
      plugin.putRaw("cap:code", "0001")
      plugin.putRaw("cap:broken", "{not-json")
      plugin.putRaw("other:stay", "1")

      val cap =
        createCapacitorStorageBondProvider(
          config =
            CapacitorStorageConfig(
              prefix = "cap:",
              group = "app-group",
              codecs = listOf(stringCodec("code")),
            ),
          plugin = plugin,
        )
      assertEquals("capacitor", cap.name)
      assertEquals(JsonPrimitive("0001"), cap.getJson("code"))
      assertNull(cap.getJson("broken"))
      cap.setJson("num", JsonPrimitive(42))
      assertEquals(listOf("app-group"), plugin.configuredGroups)
      assertEquals(setOf("code", "broken", "num"), cap.keys().toSet())

      cap.clear()
      assertTrue(cap.keys().isEmpty())
      assertEquals("1", plugin.snapshotRaw()["other:stay"])

      // Transparent web fallback when plugin == null.
      val webStorage = MemoryStorage()
      val webCap = createCapacitorStorageBondProvider(CapacitorStorageConfig(prefix = "w:"), plugin = null, webFallback = webStorage)
      assertTrue(webCap.isUsingWebFallback)
      webCap.set("k", "val") { it }
      assertEquals("val", webCap.get("k") { it })
    }

  // 46. @molecule/app-theme-css-variables
  @Test
  fun test46ThemeCssVariablesBond() {
    val storage = MemoryStorage().apply { put("mol-theme", "dark") }
    val doc = CssVariablesDocumentTarget()
    val provider =
      createCssVariablesThemeProvider(
        config =
          CssVariablesThemeConfig(
            themes = listOf(lightTheme, darkTheme),
            defaultTheme = "light",
            prefix = "mol",
            persistKey = "mol-theme",
            storage = storage,
            systemDefault = true,
            prefersDarkMode = { false },
          ),
        documentTarget = doc,
      )
    assertEquals("css-variables", provider.name)
    // Restore priority: persisted storage ("dark") wins over systemDefault (light) and defaultTheme ("light").
    assertEquals("dark", provider.getTheme().name)
    // SSR baseline remains defaultTheme ("light") independent of persisted client state.
    assertEquals("light", provider.getServerTheme().name)
    assertEquals("mol-theme-vars", doc.styleSheetId)
    assertTrue(doc.styleSheetCss.contains("--mol-color-primary:"))
    assertTrue(doc.styleSheetCss.contains(":where(:root)"))
    assertEquals("dark", doc.attributes["data-mol-theme"])
    assertEquals("dark", doc.attributes["data-mol-mode"])
    assertTrue(doc.modeRoot.hasClass("dark"))

    // Unknown setTheme(name) is a silent no-op (no throw, no notification).
    val notified = mutableListOf<String>()
    provider.subscribe { notified += it.name }
    provider.setTheme("nonexistent-theme")
    assertEquals("dark", provider.getTheme().name)
    assertTrue(notified.isEmpty())

    provider.toggleMode()
    assertEquals("light", provider.getTheme().name)
    assertEquals("light", storage.get("mol-theme"))
    assertEquals(listOf("light"), notified)
  }

  // 47. @molecule/app-theme-css-variables-liquid-glass
  @Test
  fun test47ThemeLiquidGlassBond() {
    assertEquals(ThemeMode.Light, liquidGlassLightTheme.mode)
    assertEquals("rgba(255, 255, 255, 0.55)", liquidGlassLightTheme.colors.surface)
    assertEquals("#0071e3", liquidGlassLightTheme.colors.primary)
    assertEquals("22px", liquidGlassLightTheme.borderRadius.xl)

    assertEquals(ThemeMode.Dark, liquidGlassDarkTheme.mode)
    assertEquals("rgba(40, 40, 40, 0.55)", liquidGlassDarkTheme.colors.surface)
    assertEquals("#0a84ff", liquidGlassDarkTheme.colors.primary)

    val provider = createLiquidGlassThemeProvider()
    assertEquals("liquid-glass-light", provider.getTheme().name)
    assertEquals("rgba(255, 255, 255, 0.55)", provider.getCssVariables()["--mol-color-surface"])
    provider.toggleMode()
    assertEquals("liquid-glass-dark", provider.getTheme().name)
  }

  // 48. @molecule/app-theme-nativewind
  @Test
  fun test48ThemeNativeWindBond() =
    runTest {
      val driver = InMemoryNativeWindStyleDriver(initialAppearance = ThemeMode.Light)
      val asyncStore = createAsyncStorageBondProvider()
      val provider =
        createNativeWindThemeProvider(
          config = NativeWindThemeConfig(followSystem = true, persistKey = "nw-theme"),
          asyncStorage = asyncStore,
          styleDriver = driver,
          scope = this,
        )
      assertEquals("nativewind", provider.name)
      assertTrue(provider.isFollowingSystem)
      assertEquals("light", provider.getTheme().name)
      assertEquals("system", driver.colorSchemeHistory.last())
      assertTrue(provider.compiledRootVariables().containsKey("--mol-color-primary"))

      // While followSystem == true, RN appearance change updates active theme.
      driver.emitAppearanceChange(ThemeMode.Dark)
      assertEquals("dark", provider.getTheme().name)
      assertEquals("system", driver.colorSchemeHistory.last())

      // Explicit setTheme disables followSystem, updates colorScheme, and persists asynchronously.
      provider.setTheme("light")
      runCurrent()
      assertFalse(provider.isFollowingSystem)
      assertEquals("light", driver.colorSchemeHistory.last())
      driver.emitAppearanceChange(ThemeMode.Dark)
      assertEquals("light", provider.getTheme().name)

      // Fresh provider restores persisted theme on awaitReady().
      val restored =
        createNativeWindThemeProvider(
          config = NativeWindThemeConfig(followSystem = true, persistKey = "nw-theme"),
          asyncStorage = asyncStore,
          styleDriver = InMemoryNativeWindStyleDriver(ThemeMode.Dark),
        )
      restored.awaitReady()
      assertTrue(restored.isReady)
      assertEquals("light", restored.getTheme().name)
      assertFalse(restored.isFollowingSystem)
      provider.destroy()
      restored.destroy()
    }

  // 49. @molecule/app-ui-tailwind
  @Test
  fun test49UiTailwindBond() {
    assertTrue(tailwindClassMap.get("card").contains("bg-surface"))
    assertTrue(tailwindClassMap.get("card").contains("border-border"))
    assertEquals("text-error", textTone("error"))
    assertEquals("bg-primary text-foreground-inverse", bgTone("primary"))
    assertEquals("bg-success/10 text-success", bgToneSubtle("success"))
    assertEquals("border-warning", borderTone("warning"))

    // Responsive ramps vs responsive = false opt-out.
    val responsiveGrid = tailwindClassMap.resolve("grid", mapOf("cols" to 4))
    assertTrue(responsiveGrid.contains("grid-cols-1 sm:grid-cols-2 lg:grid-cols-4"))
    val fixedGrid = tailwindClassMap.resolve("grid", mapOf("cols" to 4, "responsive" to false))
    assertTrue(fixedGrid.contains("grid-cols-4") && !fixedGrid.contains("sm:grid-cols-2"))

    val responsiveFlex = tailwindClassMap.resolve("flex", mapOf("direction" to "row"))
    assertTrue(responsiveFlex.contains("sm:flex-row"))
    val staticContainer = tailwindClassMap.resolve("container", mapOf("responsive" to false))
    assertFalse(staticContainer.contains("sm:px-6"))

    val themeVars = tailwindThemeVariables(lightTheme)
    assertEquals("var(--mol-color-primary)", themeVars["--color-primary"])

    val used = classesUsedIn("""val a = cm.get("card"); val b = cm.resolve("badge")""")
    assertTrue("bg-surface" in used)
    assertTrue("rounded-full" in used)
  }

  // 50. @molecule/app-ui-tailwind-glass
  @Test
  fun test50UiTailwindGlassBond() {
    val surfaces =
      listOf(
        "card",
        "modal",
        "toast",
        "tooltip",
        "headerBar",
        "drawer",
        "dropdownContent",
        "tabsList",
        "actionSheet",
        "dialogOverlay",
      )
    assertEquals(surfaces.toSet(), tailwindGlassOverrides.keys)
    for (surface in surfaces) {
      assertTrue(tailwindGlassClassMap.get(surface).contains("backdrop-blur-"), "Missing blur on $surface")
    }
    assertTrue(tailwindGlassClassMap.get("card").contains("backdrop-saturate-150"))
    assertTrue(tailwindGlassClassMap.resolve("card", mapOf("padding" to "lg")).contains("backdrop-blur-xl"))
    assertEquals(tailwindClassMap.get("input"), tailwindGlassClassMap.get("input"))
  }

  // 51. @molecule/app-ui-nativewind
  @Test
  fun test51UiNativeWindBond() {
    // NativeWind classMap rewrites fixed/sticky/hover, strips blur/prose/cursor, enforces touch targets.
    assertTrue(nativeWindClassMap.get("modal").contains("absolute"))
    assertFalse(nativeWindClassMap.get("modal").contains("fixed"))
    assertTrue(nativeWindClassMap.get("headerBar").contains("relative"))
    assertFalse(nativeWindClassMap.get("headerBar").contains("sticky"))
    assertTrue(nativeWindClassMap.get("button").contains("active:"))
    assertFalse(nativeWindClassMap.get("button").contains("hover:"))
    assertFalse(nativeWindClassMap.get("button").contains("cursor-"))
    assertTrue(nativeWindClassMap.get("button").contains("min-h-[44px]"))
    assertTrue(nativeWindClassMap.get("tabTrigger").contains("min-h-[36px]"))
    assertNotEquals("", nativeWindClassMap.get("nativeRootText"))
    assertNotEquals("", nativeWindClassMap.get("nativeBreakpoints"))

    // splitForNative: view vs text split, data-[...] evaluation, [&_tag]:*, fixed->absolute, bare flex->flex-row, LRU cache.
    clearNativeWindSplitCache()
    val split =
      splitForNative(
        className =
          "fixed inline-flex flex p-4 hover:bg-primary backdrop-blur-xl cursor-pointer " +
            "text-sm font-bold leading-tight truncate line-clamp-2 " +
            "data-[state=active]:text-primary data-[disabled]:opacity-50 [&_svg]:text-white grid-cols-2 gap-4",
        inheritedText = "text-foreground",
        data = mapOf("state" to "active", "disabled" to false),
      )
    assertTrue("absolute" in split.viewClass)
    assertFalse("fixed" in split.viewClass)
    assertFalse("backdrop-blur" in split.viewClass)
    assertFalse("cursor-pointer" in split.viewClass)
    assertTrue("active:bg-primary" in split.viewClass)
    assertTrue("flex-row" in split.viewClass)
    assertFalse("opacity-50" in split.viewClass)
    assertTrue("text-primary" in split.textClass)
    assertTrue("font-bold" in split.textClass)
    assertEquals("text-white", split.descendantClasses["svg"])
    assertTrue(split.truncate)
    assertEquals(2, split.lineClamp)
    assertEquals(2, split.grid?.cols)
    assertEquals("4", split.grid?.gap)
    assertEquals(18, split.lineHeightPx["base"])
    assertEquals(1, nativeWindSplitCacheSize())

    // Repeated call hits LRU cache.
    val cached =
      splitForNative(
        className =
          "fixed inline-flex flex p-4 hover:bg-primary backdrop-blur-xl cursor-pointer " +
            "text-sm font-bold leading-tight truncate line-clamp-2 " +
            "data-[state=active]:text-primary data-[disabled]:opacity-50 [&_svg]:text-white grid-cols-2 gap-4",
        inheritedText = "text-foreground",
        data = mapOf("state" to "active", "disabled" to false),
      )
    assertEquals(split, cached)
    assertEquals(1, nativeWindSplitCacheSize())
  }
}
