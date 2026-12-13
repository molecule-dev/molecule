@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class E2eTestingTest {
  @Test
  fun e2eRegistryBondErrorsEnvironmentAndRunnerDefaultsMatchContract() {
    val registry = Registry()
    assertFalse(registry.hasE2e())
    assertNull(registry.e2eOrNull())
    assertFailsWith<IllegalStateException> { registry.e2e() }

    val pw = PlaywrightE2eProvider()
    registry.bondE2e(pw)
    assertTrue(registry.hasE2e())
    assertSame(pw, registry.e2e())

    val unsupported = E2eUnsupportedException("page.pdf()", "Use Playwright.", "preview")
    assertEquals("E2EUnsupportedError", unsupported.errorName)
    assertTrue(unsupported.message.orEmpty().contains("page.pdf() is not supported by preview"))

    val timeout = E2eTimeoutException("timed out")
    assertEquals("TimeoutError", timeout.errorName)

    val strict = E2eStrictModeException("getByRole('button')", 3)
    assertEquals("E2EStrictModeError", strict.errorName)
    assertTrue(strict.message.orEmpty().contains("resolved to 3 elements"))

    assertEquals("/opt/pw", playwrightBrowsersPath(mapOf("PLAYWRIGHT_BROWSERS_PATH" to "/opt/pw"), "/home/l"))
    assertEquals("/home/l/.cache/ms-playwright", playwrightBrowsersPath(mapOf("PLAYWRIGHT_BROWSERS_PATH" to "0"), "/home/l"))

    assertEquals("custom", resolveE2eProviderName(E2eEnvironment(env = mapOf("MOL_E2E_PROVIDER" to "custom"))))
    assertEquals("preview", resolveE2eProviderName(E2eEnvironment(isSandbox = true, installedBrowsers = emptySet())))
    assertEquals(
      "playwright",
      resolveE2eProviderName(E2eEnvironment(isSandbox = true, installedBrowsers = setOf("chromium-1148"))),
    )
    assertEquals("playwright", resolveE2eProviderName(E2eEnvironment(isSandbox = false)))

    val localEnv =
      E2eEnvironment(
        isSandbox = false,
        hasAppDevScript = true,
        hasApiDevScript = true,
        env = mapOf("PORT" to "4100", "VITE_PORT" to "3100"),
      )
    val servers = e2eDevServers(localEnv)
    assertEquals(2, servers.size)
    assertEquals("http://localhost:4100/health", servers[0].url)
    assertEquals("http://localhost:3100", servers[1].url)
    assertTrue(e2eDevServers(localEnv.copy(env = mapOf("APP_BASE" to "https://staging.test"))).isEmpty())
    assertEquals(1, e2eDevServers(localEnv.copy(env = mapOf("VITE_API_URL" to "https://api.test"))).size)

    val previewDefaults = e2eRunnerDefaults(E2eEnvironment(isSandbox = true, installedBrowsers = emptySet()))
    assertEquals("1", previewDefaults.workers)
    assertFalse(previewDefaults.fullyParallel)
    assertEquals(E2E_SANDBOX_MAX_FAILURES, previewDefaults.maxFailures)
    assertEquals(E2E_SANDBOX_TEST_TIMEOUT_MS, previewDefaults.timeoutMs)
    assertEquals(0, previewDefaults.retries)

    val sandboxTwoCpu = e2eRunnerDefaults(E2eEnvironment(isSandbox = true, installedBrowsers = setOf("chromium-1"), cpuCount = 2))
    assertEquals("2", sandboxTwoCpu.workers)
    assertTrue(sandboxTwoCpu.fullyParallel)

    val ciDefaults = e2eRunnerDefaults(E2eEnvironment(isSandbox = false, env = mapOf("CI" to "true")))
    assertEquals("50%", ciDefaults.workers)
    assertEquals(2, ciDefaults.retries)
    assertEquals(E2E_DEFAULT_TEST_TIMEOUT_MS, ciDefaults.timeoutMs)
  }

  @Test
  fun playwrightProviderConnectNavigationLocatorsTracingScreenshotAndInterceptMatchContract() =
    runTest {
      val driver = SimulatedPlaywrightDriver()
      val provider = PlaywrightE2eProvider(env = mapOf("MOL_E2E_BROWSER" to "firefox", "MOL_E2E_HEADED" to "1"), driver = driver)
      assertEquals("playwright", provider.name)
      assertEquals(PlaywrightBrowserName.Firefox, provider.resolveBrowser())
      assertFalse(provider.isHeadless())

      assertFailsWith<IllegalArgumentException> { PlaywrightBrowserName.fromWire("safari") }

      val failingProvider =
        PlaywrightE2eProvider(
          driver =
            object : PlaywrightDriver {
              override suspend fun launch(
                browser: PlaywrightBrowserName,
                headless: Boolean,
                options: E2eConnectOptions,
              ): E2ePage = error("browserType.launch: Executable doesn't exist at /ms-playwright")
            },
        )
      val launchErr = assertFailsWith<IllegalStateException> { failingProvider.connect() }
      assertTrue(launchErr.message.orEmpty().contains("npx playwright install chromium"))

      val page =
        provider.connectPlaywright(
          PlaywrightConnectOptions(
            browser = PlaywrightBrowserName.Chromium,
            headed = false,
            baseUrl = "https://app.test",
            viewport = E2eViewport(1440, 900),
          ),
        ) as InMemoryE2ePage

      assertEquals(PlaywrightBrowserName.Chromium, driver.launches.last().browser)
      assertTrue(driver.launches.last().headless)

      page.startTracing("checkout")
      page.goto("/login")
      assertEquals("https://app.test/login", page.url)
      page.goto("/dashboard")
      page.goBack()
      assertEquals("https://app.test/login", page.url)
      page.goForward()
      assertEquals("https://app.test/dashboard", page.url)
      page.title = "Dashboard"
      assertEquals("Dashboard", page.evaluate("document.title").jsonPrimitive.content)

      page.setDom(
        listOf(
          E2eDomNode(id = "email", tag = "input", label = "Email", placeholder = "you@example.com", testId = "email-input"),
          E2eDomNode(id = "remember", tag = "input", role = "checkbox", label = "Remember me"),
          E2eDomNode(id = "btn-1", tag = "button", role = "button", text = "Save Draft", classes = setOf("btn")),
          E2eDomNode(id = "btn-2", tag = "button", role = "button", text = "Publish", classes = setOf("btn")),
        ),
      )

      page.getByLabel("Email").fill("luke@molecule.dev")
      assertEquals("luke@molecule.dev", page.getByTestId("email-input").inputValue())
      page.getByRole("checkbox", name = "Remember").check()
      assertTrue(page.getByRole("checkbox").isChecked())
      page.getByRole("checkbox").uncheck()
      assertFalse(page.getByRole("checkbox").isChecked())

      assertFailsWith<E2eStrictModeException> { page.locator(".btn").click() }
      page.locator(".btn").filter(hasText = "Publish").click()
      assertEquals(1, page.clickCount("btn-2"))
      assertEquals("Save Draft", page.locator(".btn").first().textContent())
      assertEquals("Publish", page.locator(".btn").last().textContent())

      page.route("**/api/items") {
        E2eMockResponse(status = 200, body = """[{"id":1}]""")
      }
      val intercepted = page.dispatchNetworkRequest(E2eInterceptedRequest("https://app.test/api/items"))
      assertEquals(200, intercepted?.status)
      page.unroute("**/api/items")
      assertNull(page.dispatchNetworkRequest(E2eInterceptedRequest("https://app.test/api/items")))

      val shot = page.screenshot(E2eScreenshotOptions(fullPage = true))
      assertEquals(1440, shot.width)
      assertTrue(shot.bytes.decodeToString().contains("fullPage=true") || shot.bytes.isNotEmpty())

      val trace = page.stopTracing()
      assertEquals("checkout", trace.name)
      assertTrue(trace.entries.any { it.action == "goto" })
      assertTrue(trace.entries.any { it.action == "click" })

      page.close()
      assertTrue(page.isClosed)
      assertTrue(driver.launches.last().contextClosed)
      assertTrue(driver.launches.last().browserClosed)
    }

  @Test
  fun previewHubAuthBridgesLogFormattingPortDiscoveryAndEvaluatePageMatchContract() =
    runTest {
      val hub = PreviewE2eHub(token = "secret-123")
      assertTrue(hub.isDriverAuthorized("127.0.0.1", "secret-123"))
      assertTrue(hub.isDriverAuthorized("::1", "secret-123"))
      assertFalse(hub.isDriverAuthorized("10.0.0.5", "secret-123"))
      assertFalse(hub.isDriverAuthorized("127.0.0.1", "wrong"))

      assertTrue(hub.isPageAuthorized("localhost:5173", "localhost:5173", null))
      assertTrue(hub.isPageAuthorized("evil.test", "localhost:5173", "secret-123"))
      assertFalse(hub.isPageAuthorized("evil.test", "localhost:5173", "bad"))

      val preview = PreviewE2eProvider(hub = hub)
      assertEquals("preview", preview.name)
      assertFailsWith<E2eTimeoutException> { preview.connect(E2eConnectOptions(timeoutMs = 100L)) }

      var disconnected = 0
      hub.registerPeer(PreviewPagePeer(id = "hidden-new", href = "http://localhost:5173/a", hidden = true, lastSeenMs = 500L))
      hub.registerPeer(PreviewPagePeer(id = "vis-old", href = "http://localhost:5173/b", hidden = false, lastSeenMs = 200L))
      hub.registerPeer(PreviewPagePeer(id = "vis-new", href = "http://localhost:5173/c", hidden = false, lastSeenMs = 400L))
      assertEquals("vis-new", hub.selectPreferredPeer()?.id)
      hub.onPeerDisconnect("vis-new") { disconnected++ }
      hub.disconnectPeer("vis-new")
      assertEquals(1, disconnected)
      assertEquals("vis-old", hub.selectPreferredPeer()?.id)

      val page = preview.connect()
      assertEquals("http://localhost:5173/b", page.url)
      page.goto("http://localhost:5173/settings")
      assertEquals("http://localhost:5173/settings", page.url)
      page.setViewportSize(E2eViewport(375, 667))
      assertEquals(E2eViewport(375, 667), page.viewport)

      val shotErr = assertFailsWith<E2eUnsupportedException> { page.screenshot() }
      assertTrue(shotErr.message.orEmpty().contains("the preview bond"))
      assertFailsWith<E2eUnsupportedException> { page.route("**/api") { null } }
      assertFailsWith<E2eUnsupportedException> { page.unroute("**/api") }
      assertFailsWith<E2eUnsupportedException> { page.unrouteAll() }
      page.close()
      assertTrue(page.isClosed)

      val dirtyHtml =
        """
        <html><head>
        <!-- mol:fonts -->
        <link rel="stylesheet" href="/fonts.css" />
        <!-- mol:nav-bridge:start -->
        <script>console.log('bridge')</script>
        <!-- mol:nav-bridge:end -->
        <!-- mol:runtime-bridge -->
        <script>window.__rt = 1</script>
        <script src="/__mol/bridges/interact.js"></script>
        <!-- mol:stale-shim -->
        </head></html>
        """.trimIndent()
      val cleaned = stripPreviewBridges(dirtyHtml)
      assertTrue(cleaned.contains("<!-- mol:fonts -->"))
      assertFalse(cleaned.contains("mol:nav-bridge"))
      assertFalse(cleaned.contains("mol:runtime-bridge"))
      assertFalse(cleaned.contains("/__mol/"))
      assertFalse(cleaned.contains("mol:stale-shim"))
      assertEquals(
        listOf("index.html"),
        findPreviewBridgeReferences(mapOf("index.html" to dirtyHtml, "clean.html" to cleaned, "app.js" to "/__mol/")),
      )

      val warnLog = formatPreviewLogEntry("console", "warning", "slow query", nowMs = 1_700_000_000_000L)
      assertTrue(assertNotNull(warnLog).contains("[warn] slow query"))
      val errLog =
        formatPreviewLogEntry(
          eventType = "pageerror",
          message = "x".repeat(3000),
          url = "app.js",
          lineNumber = 12,
          nowMs = 1_700_000_000_000L,
        )
      assertTrue(assertNotNull(errLog).length < 2100)
      assertNull(formatPreviewLogEntry("ping"))

      assertEquals(
        listOf(4001, 5174, 5173, 3001, 3000),
        discoverPreviewPorts(4001, mapOf("MOL_E2E_PREVIEW_PORT" to "5174", "VITE_PORT" to "3001")),
      )
    }

  @Test
  fun consoleGuardPollingAssertionsAndDefaultFixturesMatchContract() =
    runTest {
      val page = InMemoryE2ePage(initialUrl = "https://app.test/home", initialTitle = "Home")
      val guard = E2eConsoleGuard()
      val detach = guard.attach(page)

      page.emitConsole(E2eConsolePayload("error", "[vite] server connection lost"))
      page.emitConsole(E2eConsolePayload("error", "Service Worker registration failed 404"))
      page.emitConsole(E2eConsolePayload("error", "DevTools failed to load SourceMap: https://cdn.stripe.com/v3.js.map"))
      page.emitConsole(E2eConsolePayload("warn", "just a warning"))
      guard.assertNoErrors()

      guard.allowConsoleError("[unclosed-regex")
      page.emitConsole(E2eConsolePayload("error", "Known [unclosed-regex error"))
      guard.assertNoErrors()

      page.emitConsole(E2eConsolePayload("error", "Unhandled API 500", "api.ts", 88))
      page.emitPageError(E2eErrorPayload("ReferenceError: foo is not defined"))
      assertEquals(2, guard.errors().size)
      assertFailsWith<AssertionError> { guard.assertNoErrors() }
      detach()

      val wildcardGuard = E2eConsoleGuard()
      wildcardGuard.allowConsoleError(null)
      assertTrue(wildcardGuard.shouldIgnore("anything"))

      page.setDom(
        listOf(
          E2eDomNode(
            id = "heading",
            tag = "h1",
            role = "heading",
            text = "Welcome Home",
            attributes = mapOf("data-state" to "ready"),
          ),
          E2eDomNode(id = "input-name", tag = "input", label = "Name", value = "Ada", enabled = true),
          E2eDomNode(id = "agree", tag = "input", role = "checkbox", checked = true, enabled = false),
          E2eDomNode(id = "hidden-box", tag = "div", text = "Secret", visible = false),
        ),
      )

      expectPage(page, timeoutMs = 100L).toHaveUrl("https://app.test/home")
      expectPage(page, timeoutMs = 100L).toHaveUrl(Regex("/home$"))
      expectPage(page, timeoutMs = 100L).toHaveTitle("Home")
      expectPage(page, timeoutMs = 100L).not.toHaveTitle("Other")

      expectLocator(page.getByRole("heading"), timeoutMs = 100L).toBeVisible()
      expectLocator(page.getByRole("heading"), timeoutMs = 100L).toHaveText("Welcome Home")
      expectLocator(page.getByRole("heading"), timeoutMs = 100L).toContainText("Welcome")
      expectLocator(page.getByRole("heading"), timeoutMs = 100L).toHaveAttribute("data-state", "ready")
      expectLocator(page.getByLabel("Name"), timeoutMs = 100L).toHaveValue("Ada")
      expectLocator(page.getByLabel("Name"), timeoutMs = 100L).toBeEnabled()
      expectLocator(page.getByRole("checkbox"), timeoutMs = 100L).toBeChecked()
      expectLocator(page.getByRole("checkbox"), timeoutMs = 100L).toBeDisabled()
      expectLocator(page.locator("#hidden-box"), timeoutMs = 100L).toBeHidden()
      expectLocator(page.locator("input"), timeoutMs = 100L).toHaveCount(2)
      assertFailsWith<E2eTimeoutException> {
        expectLocator(page.getByText("Does Not Exist"), timeoutMs = 40L).toBeVisible()
      }

      val fixtures = E2eDefaultFixtures()
      val user = fixtures.createUser("alice@example.test", "Alice")
      val admin = fixtures.createAdmin()
      assertEquals(2, fixtures.users().size)
      assertEquals("admin", admin.role)

      val session = fixtures.createSession(user.id, ttlMs = 10_000L)
      assertEquals(fixtures.clock.nowMs(), fixtures.clock.nowInstant().toEpochMilliseconds())
      assertEquals(session.id, fixtures.sessionByToken(session.token)?.id)
      fixtures.clock.advanceBy(15_000L)
      assertNull(fixtures.sessionByToken(session.token))

      fixtures.seed("plan", JsonPrimitive("pro"))
      fixtures.seedAll(mapOf("seats" to JsonPrimitive(5)))
      assertEquals(JsonPrimitive("pro"), fixtures.getSeeded("plan"))
      assertEquals(setOf("plan", "seats"), fixtures.seededKeys())

      fixtures.mockServer.get("/api/users") { E2eMockResponse(status = 200, body = """[{"name":"Alice"}]""") }
      val mockRes = fixtures.mockServer.handle(E2eInterceptedRequest("https://app.test/api/users", "GET"))
      assertEquals(200, mockRes.status)
      assertEquals(404, fixtures.mockServer.handle(E2eInterceptedRequest("https://app.test/missing", "GET")).status)
      assertEquals(2, fixtures.mockServer.recordedRequests().size)

      fixtures.reset()
      assertTrue(fixtures.users().isEmpty())
      assertTrue(fixtures.seededKeys().isEmpty())
      assertTrue(fixtures.mockServer.recordedRequests().isEmpty())
    }
}
