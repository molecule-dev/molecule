@file:OptIn(kotlin.time.ExperimentalTime::class, kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule

import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CoreGroupC1ParityTest {
  @Test
  fun httpClientVerbsJoinBaseUrlHeaderDedupAndInterceptorsWork() =
    runTest {
      val seen = mutableListOf<HttpRequestConfig>()
      val client =
        createFetchClient(
          config =
            HttpClientConfig(
              baseURL = "https://example.test/api",
              defaultHeaders = mapOf("Accept" to "application/json", "X-Env" to "dev"),
              authScheme = "Token",
            ),
          executor = { cfg ->
            seen += cfg
            RawHttpResponse(
              status = 200,
              statusText = "OK",
              headers = mapOf("Content-Type" to "application/json"),
              bodyText = """{"ok":true}""",
            )
          },
        )
      client.setAuthToken("abc123")
      val unsubReq =
        client.addRequestInterceptor { cfg ->
          cfg.copy(headers = cfg.headers + ("X-Intercepted" to "yes"))
        }
      val unsubResp =
        client.addResponseInterceptor { resp ->
          resp.copy(headers = resp.headers + ("X-Resp-Tagged" to "1"))
        }

      val res =
        client.get(
          "/api/users",
          HttpRequestConfig(
            headers = mapOf("x-env" to "prod"),
            params = mapOf("q" to "hello world", "skip" to null),
          ),
        )
      assertEquals(200, res.status)
      assertEquals("1", res.headers["X-Resp-Tagged"])
      assertEquals("https://example.test/api/users?q=hello%20world", seen.single().url)
      assertEquals("prod", seen.single().headers["x-env"])
      assertNull(seen.single().headers["X-Env"])
      assertEquals("Token abc123", seen.single().headers["Authorization"])
      assertEquals("yes", seen.single().headers["X-Intercepted"])

      assertEquals("https://other.test/x", joinBaseUrl("https://example.test/api", "https://other.test/x"))
      assertEquals("//cdn.test/a.js", joinBaseUrl("https://example.test/api", "//cdn.test/a.js"))
      unsubReq()
      unsubResp()

      val reg = Registry()
      assertFalse(reg.hasHttpClient())
      reg.setHttpClient(client)
      assertTrue(reg.hasHttpClient())
      reg.setAuthTokenSource { "dynamic-token" }
      assertEquals("dynamic-token", reg.getHttpClient().getAuthToken())
    }

  @Test
  fun httpClientErrorsHtmlRejectionAuthEventsRetryAuthGateUnwrapKeepaliveAndStreamingWork() =
    runTest {
      val authEvents = mutableListOf<HttpAuthErrorEvent>()
      var attempts = 0
      val client =
        createFetchClient(
          config = HttpClientConfig(baseURL = "https://api.test", retry = RetryOptions(maxRetries = 2, baseDelayMs = 1L)),
          executor = { cfg ->
            attempts++
            when (cfg.url) {
              "https://api.test/html" ->
                RawHttpResponse(200, "OK", mapOf("Content-Type" to "text/html"), "<html>oops</html>")
              "https://api.test/unauth" ->
                RawHttpResponse(401, "Unauthorized", mapOf("Content-Type" to "application/json"), """{"error":"Expired token"}""")
              "https://api.test/flaky" ->
                if (attempts < 3) {
                  RawHttpResponse(503, "Unavailable", mapOf("Retry-After" to "0"), "")
                } else {
                  RawHttpResponse(200, "OK", mapOf("Content-Type" to "application/json"), """{"recovered":true}""")
                }
              else -> RawHttpResponse(200, "OK", bodyText = "plain")
            }
          },
          delayFn = {},
        )
      client.setAuthToken("secret-tok")
      client.onAuthError { authEvents += it }

      val htmlErr = assertFailsWith<HttpError> { client.get("/html") }
      assertTrue(isHttpError(htmlErr))
      assertEquals("http.error.unexpectedHtml", htmlErr.errorKey)

      val authErr = assertFailsWith<HttpError> { client.get("/unauth") }
      assertTrue(isAuthFailure(authErr))
      assertEquals("Expired token", serverErrorMessage(authErr))
      assertEquals(1, authEvents.size)
      assertTrue(authEvents.single().sentCredentials)
      assertEquals("[REDACTED]", authErr.config?.headers?.get("Authorization"))

      val recovered = client.get("/flaky")
      assertEquals(200, recovered.status)
      assertEquals(3, attempts)

      // Retry classifiers & Retry-After
      assertTrue(isIdempotentRequest(HttpRequestConfig(method = "GET")))
      assertFalse(isIdempotentRequest(HttpRequestConfig(method = "POST")))
      assertTrue(isIdempotentRequest(HttpRequestConfig(method = "POST", headers = mapOf("Idempotency-Key" to "k1"))))
      assertFalse(shouldRetryRequest(HttpRequestConfig(method = "GET"), HttpError("aborted", 0, aborted = true), 0))
      assertFalse(shouldRetryRequest(HttpRequestConfig(method = "GET"), HttpError("ise", 500), 0))
      assertTrue(shouldRetryRequest(HttpRequestConfig(method = "GET"), HttpError("bad gw", 502), 0))
      assertEquals(5_000L, parseRetryAfter("5"))
      assertEquals(0L, parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", nowMillis = 2_000_000_000_000L))
      assertTrue(isNoResponse(HttpError("net", 0)))
      assertTrue(isAborted(HttpError("abort", 0, aborted = true)))
      assertEquals("https://[REDACTED]@a.test/p?token=[REDACTED]", redactUrlCredentials("https://u:p@a.test/p?token=xyz"))

      // AuthGate dedup + skipAuthGate + stall
      var gateCalls = 0
      val stalls = mutableListOf<String>()
      val gate = AuthGateController(stallTimeoutMs = 50L, onStall = { stalls += it })
      gate.setAuthGate {
        gateCalls++
        delay(10L)
      }
      gate.awaitAuthGate(HttpRequestConfig(skipAuthGate = true))
      assertEquals(0, gateCalls)
      val j1 = launch { gate.awaitAuthGate() }
      val j2 = launch { gate.awaitAuthGate() }
      j1.join()
      j2.join()
      assertEquals(1, gateCalls)

      // Envelope unwrapList / unwrapSingle
      assertEquals(2, unwrapList(Json.parseToJsonElement("""[1,2]""")).size)
      assertEquals(2, unwrapList(Json.parseToJsonElement("""{"data":[1,2]}""")).size)
      assertEquals(2, unwrapList(Json.parseToJsonElement("""{"articles":[1,2],"articlesCount":2}""")).size)
      assertEquals(0, unwrapList(Json.parseToJsonElement("""{"id":1,"tags":["a"],"title":"post"}""")).size)
      assertNotNull(unwrapSingle(Json.parseToJsonElement("""{"data":{"id":1}}""")))
      assertEquals("1", unwrapSingle(Json.parseToJsonElement("""{"data":{"id":"1"}}"""))?.get("id")?.jsonPrimitive?.content)
      assertEquals(
        "res",
        unwrapSingle(Json.parseToJsonElement("""{"id":"res","data":{"nested":true}}"""))?.get("id")?.jsonPrimitive?.content,
      )
      assertNull(unwrapSingle(Json.parseToJsonElement("""{}""")))

      // Keepalive budget
      val ka = KeepaliveTracker(maxBodyBytes = 100, totalBudgetBytes = 150)
      assertNull(ka.reserve(101))
      val rel1 = assertNotNull(ka.reserve(80))
      val rel2 = assertNotNull(ka.reserve(70))
      assertNull(ka.reserve(1))
      assertEquals(150, ka.bytesInFlight())
      rel1()
      rel2()
      assertEquals(0, ka.bytesInFlight())

      // Streaming UTF-8 multibyte split (euro sign = E2 82 AC)
      val euroBytes = "hi\u20AC!".encodeToByteArray()
      val chunks = listOf(euroBytes.copyOfRange(0, 3), euroBytes.copyOfRange(3, euroBytes.size))
      assertEquals("hi\u20AC!", decodeStreamingBody(chunks).joinToString(""))
    }

  @Test
  fun realtimeProviderRoomsEventsPresenceAndReconnectWork() =
    runTest {
      val reg = Registry()
      assertFalse(reg.hasRealtimeProvider())
      assertFailsWith<IllegalStateException> { reg.getRealtimeProvider() }

      var reconnectAttempts = 0
      val provider =
        InMemoryRealtimeProvider(
          scope = this,
          clientId = "u-1",
          reconnectCheck = { attempt ->
            reconnectAttempts = attempt
            attempt >= 2
          },
          delayFn = {},
        )
      reg.setRealtimeProvider(provider)
      assertTrue(reg.hasRealtimeProvider())

      val conn =
        reg.connectRealtime(
          "wss://rt.test",
          RealtimeConnectionOptions(autoReconnect = true, reconnectDelayMs = 10L, maxRetries = 5),
        ) as InMemoryRealtimeConnection
      assertTrue(conn.isConnected())
      assertEquals(RealtimeConnectionState.Connected, conn.getState())

      val states = mutableListOf<RealtimeConnectionState>()
      var reconnectedCount = 0
      val presenceUpdates = mutableListOf<Pair<String, Int>>()
      conn.onStateChange { states += it }
      conn.onReconnect { reconnectedCount++ }
      conn.onPresenceChange { list, room -> presenceUpdates += room to list.size }

      conn.joinRoom("lobby")
      assertEquals(1, conn.getPresence("lobby").size)
      conn.send("ping", JsonPrimitive(1))
      conn.sendTo("lobby", "chat", buildJsonObject { put("text", JsonPrimitive("hi")) })
      assertEquals(2, conn.sentMessages.size)
      assertEquals("lobby", conn.sentMessages[1].roomId)

      val received = mutableListOf<String>()
      val h1: (kotlinx.serialization.json.JsonElement?) -> Unit = { received += "h1:${it?.jsonPrimitive?.content}" }
      val h2: (kotlinx.serialization.json.JsonElement?) -> Unit = { received += "h2:${it?.jsonPrimitive?.content}" }
      conn.on("msg", h1)
      conn.on("msg", h2)
      conn.emitIncoming("msg", JsonPrimitive("a"))
      conn.off("msg", h1)
      conn.emitIncoming("msg", JsonPrimitive("b"))
      conn.off("msg")
      conn.emitIncoming("msg", JsonPrimitive("c"))
      assertEquals(listOf("h1:a", "h2:a", "h2:b"), received)

      conn.simulateConnectionDrop()
      testScheduler.advanceUntilIdle()
      assertEquals(2, reconnectAttempts)
      assertEquals(1, reconnectedCount)
      assertTrue(RealtimeConnectionState.Reconnecting in states)
      assertEquals(RealtimeConnectionState.Connected, conn.getState())

      conn.leaveRoom("lobby")
      assertEquals(0, conn.getPresence("lobby").size)
      assertTrue(presenceUpdates.any { it.first == "lobby" && it.second == 1 })
      conn.disconnect()
      assertFalse(conn.isConnected())
      assertEquals(RealtimeConnectionState.Disconnected, conn.getState())
    }

  @Test
  fun appUtilitiesCoverAsyncClipboardDateBase64ErrorFormatRandomStringUrlAndValidation() =
    runTest {
      // Async: sleep, debounce, throttle, retryAsync
      sleep(0L)
      val debounced = mutableListOf<String>()
      val d = debounce<String>(this, 50L) { debounced += it }
      d("a")
      d("b")
      testScheduler.advanceTimeBy(60L)
      testScheduler.runCurrent()
      assertEquals(listOf("b"), debounced)

      var fakeNow = 1_000L
      val throttled = mutableListOf<Int>()
      val th = throttle<Int>(100L, clock = { fakeNow }) { throttled += it }
      assertTrue(th(1))
      fakeNow = 1_050L
      assertFalse(th(2))
      fakeNow = 1_100L
      assertTrue(th(3))
      assertEquals(listOf(1, 3), throttled)

      var tries = 0
      val retried =
        retryAsync(AsyncRetryOptions(maxAttempts = 3, initialDelayMs = 1L), delayFn = {}) {
          tries++
          if (tries < 3) error("boom")
          "ok"
        }
      assertEquals("ok", retried)
      assertEquals(3, tries)

      // Clipboard safe helpers
      var saved = ""
      val clip =
        object : Clipboard {
          override suspend fun write(value: String) {
            saved = value
          }

          override suspend fun read(): String = saved
        }
      assertTrue(copyToClipboard("hello", clip))
      assertEquals("hello", readFromClipboard(clip))
      val failingClip =
        object : Clipboard {
          override suspend fun write(value: String) = error("denied")

          override suspend fun read(): String = error("denied")
        }
      assertFalse(copyToClipboard("x", failingClip))
      assertNull(readFromClipboard(failingClip))

      // timeAgo
      val now = 1_700_000_000_000L
      assertEquals("just now", timeAgo(now - 10_000L, TimeAgoOptions(nowMillis = now)))
      assertEquals("now", timeAgo(now - 10_000L, TimeAgoOptions(abbreviate = true, nowMillis = now)))
      assertEquals("5 minutes ago", timeAgo(now - 5 * 60_000L, TimeAgoOptions(nowMillis = now)))
      assertEquals("5m", timeAgo(now - 5 * 60_000L, TimeAgoOptions(abbreviate = true, nowMillis = now)))
      assertEquals("2 hours ago", timeAgo(now - 2 * 3_600_000L, TimeAgoOptions(nowMillis = now)))
      assertEquals("3d", timeAgo(now - 3 * 86_400_000L, TimeAgoOptions(abbreviate = true, nowMillis = now)))
      assertEquals("2 weeks ago", timeAgo(now - 14 * 86_400_000L, TimeAgoOptions(nowMillis = now)))
      assertEquals("1 year ago", timeAgo(now - 400L * 86_400_000L, TimeAgoOptions(nowMillis = now)))
      assertEquals("n/a", timeAgo(Double.NaN, TimeAgoOptions(invalidFallback = "n/a")))

      // URL-safe base64 round-trip
      val rawBytes = byteArrayOf(0, 1, 2, -1, -2, 62, 63, 127)
      val b64 = byteArrayToUrlBase64(rawBytes)
      assertFalse('=' in b64)
      assertFalse('+' in b64)
      assertFalse('/' in b64)
      assertContentEquals(rawBytes, urlBase64ToByteArray(b64))

      // getErrorMessage
      assertEquals(defaultErrorMessages["UNAUTHORIZED"], getErrorMessage(HttpError("unauth", 401)))
      assertEquals("Custom NF", getErrorMessage(StructuredErrorObject(code = "NOT_FOUND"), mapOf("NOT_FOUND" to "Custom NF")))
      assertEquals(
        "i18n-net",
        getErrorMessage(RuntimeException("fetch failed"), t = { k, _ ->
          if (k ==
            "errors.NETWORK_ERROR"
          ) {
            "i18n-net"
          } else {
            ""
          }
        }),
      )

      // Formatting
      assertEquals("0 B", getHumanFileSize(0))
      assertEquals("1.50 KB", getHumanFileSize(1536))
      assertEquals("1,234.50", formatUtilityNumber(1234.5, "en-US", 2))
      assertEquals("1.234,50", formatUtilityNumber(1234.5, "de-DE", 2))
      assertEquals("$1,234.50", formatUtilityCurrency(1234.5, "USD", "en-US"))
      assertEquals("75%", formatUtilityPercent(0.75, 0))

      // Random & UUID
      val rs = randomString(24)
      assertEquals(24, rs.length)
      val id1 = uuidV4()
      val id2 = uuidV4()
      assertNotEquals(id1, id2)
      assertTrue(Regex("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").matches(id1))

      // String helpers
      assertTrue(
        isAlphanumeric(
          "abc_123-x y",
          AlphanumericOptions(allowSpaces = true, allowDashes = true, allowUnderscores = true, minLength = 3, maxLength = 20),
        ),
      )
      assertFalse(isAlphanumeric("abc", AlphanumericOptions(minLength = 5, maxLength = 3)))
      assertEquals("ab12", alphanumeric("a!b@1#2"))
      assertEquals("he...", truncate("hello world", 5))
      assertEquals("..", truncate("hello", 2))
      assertEquals("", truncate("hello", 0))
      assertEquals("Hello World", toTitleCase("hello WORLD"))
      assertEquals("hello-world-now", toKebabCase("helloWorld_now"))
      assertEquals("helloWorldNow", toCamelCase("hello-world_now"))

      // URL & Validation
      val qs = toQueryString(mapOf("a" to "1 2", "b" to "x", "skip" to null))
      assertEquals(mapOf("a" to "1 2", "b" to "x"), parseQueryString(qs))
      assertTrue(isInternalUrl("/dashboard"))
      assertTrue(isInternalUrl("https://app.test/home", "https://app.test"))
      assertFalse(isInternalUrl("https://evil.test/home", "https://app.test"))
      var openedTarget = ""
      openUrl("https://app.test", OpenUrlOptions(newWindow = true)) { _, t -> openedTarget = t }
      assertEquals("_blank", openedTarget)
      val navigated = mutableListOf<String>()
      assertTrue(handleAnchorClick(AnchorClickEvent("/settings"), { navigated += it }))
      assertFalse(handleAnchorClick(AnchorClickEvent("/settings", metaKey = true), { navigated += it }))
      assertEquals(listOf("/settings"), navigated)

      assertTrue(isEmail("user.name+tag@example.co"))
      assertFalse(isEmail("not-an-email"))
      assertTrue(isUrl("https://molecule.dev/docs"))
      assertFalse(isUrl("javascript:alert(1)"))
    }

  @Test
  fun uiCoreClassMapAutomationOverlayGeometryToastCountdownSpinnerMarkAndFieldChangeWork() =
    runTest {
      val reg = Registry()
      assertFalse(reg.hasClassMap())
      assertFailsWith<IllegalStateException> { reg.getClassMap() }

      val echo = createEchoClassMap(mapOf("custom" to "my-custom"))
      val extended = extendClassMap(echo, mapOf("button" to "btn-base"), mapOf("chip" to { p -> "chip-${p["tone"]}" }))
      reg.setClassMap(extended)
      assertTrue(reg.hasClassMap())
      assertEquals("btn-base", reg.getClassMap().get("button"))
      assertEquals("chip-ok", reg.getClassMap().resolve("chip", mapOf("tone" to "ok")))
      assertEquals("a b", extended.cn("a", null, "  ", "b"))
      assertEquals("p-4", extended.sp("p", "4"))
      assertEquals("active", extended.`when`(true, "active", "idle"))
      assertEquals("fieldWrapper", fieldLayout(extended).wrapper)

      // Automation IDs
      assertEquals("button:submit", molId("button", "submit"))
      assertEquals("button:submit:primary", molId("button", "submit", "primary"))
      assertEquals(mapOf("data-mol-id" to "button:submit"), molIdProps("button:submit"))
      assertEquals("""[data-mol-id="button:submit"]""", molSelector("button:submit"))
      assertEquals("""[data-mol-id^="table:"]""", molSelectorPrefix("table:"))

      // Overlay position geometry (all placements, flip-shift, clamp)
      val vp = OverlayViewport(400.0, 300.0)
      val bottomAnchor = OverlayRect(100.0, 260.0, 80.0, 30.0)
      val flipped =
        calculateOverlayPosition(
          anchor = bottomAnchor,
          surfaceWidth = 120.0,
          surfaceHeight = 60.0,
          viewport = vp,
          geometry =
            OverlayAnchorGeometry(
              placement = OverlayPlacement.Bottom,
              offset = 8.0,
              padding = 8.0,
              collision = OverlayCollision.FlipShift,
            ),
        )
      assertTrue(flipped.flipped)
      assertEquals(OverlayPlacement.Top, flipped.placement)

      val unflipped =
        calculateOverlayPosition(
          anchor = OverlayRect(10.0, 10.0, 40.0, 20.0),
          surfaceWidth = 500.0,
          surfaceHeight = 50.0,
          viewport = vp,
          geometry = OverlayAnchorGeometry(placement = OverlayPlacement.BottomStart, collision = OverlayCollision.Shift),
        )
      assertEquals(8.0, unflipped.x)

      // ToastCountdown pause/resume + idempotent dismiss + duration 0
      var now = 0L
      var dismissed = 0
      val countdown = ToastCountdown(this, onDismiss = { dismissed++ }, clock = { now }, delayFn = { delay(it) })
      countdown.start(0L)
      testScheduler.advanceTimeBy(1_000L)
      assertEquals(0, dismissed)

      countdown.start(100L)
      now = 40L
      countdown.setPaused("hover", true)
      countdown.setPaused("focus", true)
      assertEquals(60L, countdown.remainingMillis())
      countdown.setPaused("hover", false)
      // Still paused by focus
      testScheduler.advanceTimeBy(200L)
      assertEquals(0, dismissed)
      countdown.setPaused("focus", false)
      testScheduler.advanceTimeBy(70L)
      testScheduler.runCurrent()
      assertEquals(1, dismissed)
      countdown.dismiss()
      assertEquals(1, dismissed)

      // Spinner Mark SVG
      val gradSvg = moleculeSpinnerMarkSvg(SpinnerMarkOptions(ariaLabel = "Loading \"data\""))
      assertTrue("<defs>" in gradSvg)
      assertTrue("""role="status"""" in gradSvg)
      assertTrue("""aria-label="Loading &quot;data&quot;"""" in gradSvg)
      assertFalse("aria-hidden" in gradSvg)

      val monoSvg = moleculeSpinnerMarkSvg(SpinnerMarkOptions(paint = SpinnerMarkPaint.Mono))
      assertFalse("<defs>" in monoSvg)
      assertTrue("""aria-hidden="true"""" in monoSvg)

      // KitFieldChangeEvent
      assertTrue(isFieldChangeEvent(KitFieldChangeEvent("email", "a@b.com")))
      assertFalse(isFieldChangeEvent("plain"))
    }
}
