@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CoreGroupC2ParityTest {
  private data class CustomUser(
    val handle: String,
    val email: String,
    val bio: String? = null,
  )

  private fun makeJwt(expSeconds: Long): String {
    val header = byteArrayToUrlBase64("""{"alg":"HS256","typ":"JWT"}""".encodeToByteArray())
    val payload = byteArrayToUrlBase64("""{"sub":"u1","exp":$expSeconds}""".encodeToByteArray())
    return "$header.$payload.sig"
  }

  @Test
  fun jwtHelpersTokenStorageBrowserStorageFallbackAndConfigurableAuthClientWork() =
    runTest {
      val futureToken = makeJwt(2_000_000_000L)
      val pastToken = makeJwt(1_000L)
      assertEquals("u1", parseJwt(futureToken)?.get("sub")?.jsonPrimitive?.content)
      assertNull(parseJwt("not-a-jwt"))
      assertFalse(isTokenExpired(futureToken, bufferSeconds = 60L, nowMillis = 1_700_000_000_000L))
      assertTrue(isTokenExpired(pastToken, nowMillis = 1_700_000_000_000L))
      assertTrue(isTokenExpired("invalid"))

      // Blocked browser storage falls back to memory silently
      val throwingBacking =
        object : AuthStorageAdapter {
          override fun getItem(key: String): String? = error("blocked")

          override fun setItem(
            key: String,
            value: String,
          ) = error("quota")

          override fun removeItem(key: String) = error("blocked")
        }
      val storage = createBrowserStorageAdapter("local", throwingBacking)
      storage.setItem("k", "v")
      assertEquals("v", storage.getItem("k"))
      val ts = createTokenStorage(storage, tokenKey = "custom_tok")
      ts.setAccessToken("tok-1")
      assertEquals("tok-1", storage.getItem("custom_tok"))
      storage.setItem("mol_auth_user", "corrupt{json")
      assertNull(ts.getUserJson())
      ts.clear()
      assertNull(ts.getAccessToken())

      // Full JwtAuthClient lifecycle: login, envelope, updateProfile field-wise merge, logout swallowing 500, cookieRestore
      val seen = mutableListOf<HttpRequestConfig>()
      var meStatus = 200
      val http =
        createFetchClient(
          executor = { cfg ->
            seen += cfg
            when {
              cfg.url.endsWith("/login") ->
                RawHttpResponse(
                  200,
                  "OK",
                  bodyText =
                    """{"user":{"handle":"ada","email":"ada@test","bio":"hello"},""" +
                      """"accessToken":"$futureToken","refreshToken":"ref-1"}""",
                )
              cfg.url.endsWith("/profile") ->
                RawHttpResponse(200, "OK", bodyText = """{"user":{"handle":"ada","email":"ada@test"}}""")
              cfg.url.endsWith("/logout") ->
                RawHttpResponse(500, "Error", bodyText = """{"error":"server down"}""")
              cfg.url.endsWith("/me") ->
                if (meStatus == 200) {
                  RawHttpResponse(200, "OK", bodyText = """{"user":{"handle":"ada","email":"ada@test"}}""")
                } else {
                  RawHttpResponse(meStatus, "Err", bodyText = """{"error":"denied"}""")
                }
              else -> RawHttpResponse(200, "OK", bodyText = "{}")
            }
          },
        )
      val cfg =
        AuthClientConfig<CustomUser>(
          baseURL = "https://auth.test",
          loginEndpoint = "/login",
          logoutEndpoint = "/logout",
          profileEndpoint = { "/profile" },
          currentUserEndpoint = "/me",
          currentUserRejectionStatuses = setOf(400, 401, 403),
          requestEnvelope = "credentials",
          authScheme = "Token",
          mapAuthResponse = { obj ->
            val uObj = obj["user"] as? JsonObject
            val user =
              uObj?.let {
                CustomUser(
                  handle = it["handle"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                  email = it["email"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                  bio = it["bio"]?.jsonPrimitive?.contentOrNull,
                )
              }
            AuthResult(
              user = user,
              accessToken = obj["accessToken"]?.jsonPrimitive?.contentOrNull,
              refreshToken = obj["refreshToken"]?.jsonPrimitive?.contentOrNull,
            )
          },
          encodeUser = { u ->
            buildJsonObject {
              put("handle", JsonPrimitive(u.handle))
              put("email", JsonPrimitive(u.email))
              if (u.bio != null) put("bio", JsonPrimitive(u.bio))
            }
          },
          decodeUser = { obj ->
            val h = obj["handle"]?.jsonPrimitive?.contentOrNull ?: return@AuthClientConfig null
            CustomUser(h, obj["email"]?.jsonPrimitive?.contentOrNull.orEmpty(), obj["bio"]?.jsonPrimitive?.contentOrNull)
          },
        )
      val auth = createJwtAuthClient(cfg, http, this)
      val res = auth.login(buildJsonObject { put("email", JsonPrimitive("ada@test")) })
      assertEquals("ada", res.user?.handle)
      assertTrue(auth.isAuthenticated())
      assertTrue(seen.first().data?.let { it is JsonObject && "credentials" in it } == true)

      // updateProfile with JsonNull clears bio while preserving omitted email
      val updated = auth.updateProfile(buildJsonObject { put("bio", JsonNull) })
      assertEquals("ada@test", updated.email)
      assertNull(updated.bio)

      // Unchanged user validateSession must not notify subscribers
      var notifications = 0
      val unsub = auth.subscribe { notifications++ }
      auth.validateSession()
      assertEquals(0, notifications)

      // 503 during validateSession sets Unavailable (does not clear session)
      meStatus = 503
      val unavail = auth.validateSession()
      assertEquals(AuthStatus.Unavailable, unavail.status)

      // Custom rejection status 400 clears session
      meStatus = 400
      val rejected = auth.validateSession()
      assertEquals(AuthStatus.Unauthenticated, rejected.status)
      assertNull(auth.getUser())

      // Re-login then logout swallows 500 and clears local state
      auth.login(buildJsonObject { put("email", JsonPrimitive("ada@test")) })
      auth.logout()
      assertFalse(auth.isAuthenticated())
      assertNull(auth.getAccessToken())

      // setUser(null) clears local state without hitting server
      auth.setUser(CustomUser("bob", "bob@test"))
      assertTrue(auth.isAuthenticated())
      auth.setUser(null)
      assertFalse(auth.isAuthenticated())
      unsub()

      val reg = Registry()
      assertFalse(reg.hasAuthClient())
      reg.setAuthClient(auth)
      assertTrue(reg.hasAuthClient())
      assertEquals(auth, reg.getAuthClient())
    }

  @Test
  fun i18nProviderPluralizationLazyLoadingRichMessagesFormattingAndI18nErrorWork() =
    runTest {
      var lazyLoads = 0
      val provider =
        createSimpleI18nProvider(
          initialLocale = "en",
          initialLocales =
            listOf(
              LocaleConfig(
                code = "en",
                name = "English",
                translations =
                  mapOf(
                    "greeting" to "Hello {{ name }} ({role})!",
                    "items_one" to "{{count}} item",
                    "items_other" to "{{count}} items",
                    "rich" to "<p>Welcome <strong>{{name}}</strong></p>",
                    "badRich" to "<p><div>{{val}}</div></p>",
                  ),
              ),
              LocaleConfig(
                code = "ru",
                name = "Russian",
                loader = {
                  lazyLoads++
                  mapOf(
                    "items_one" to "{{count}} элемент",
                    "items_few" to "{{count}} элемента",
                    "items_many" to "{{count}} элементов",
                  )
                },
              ),
            ),
        )
      provider.registerContent("billing") { loc -> mapOf("billing" to mapOf("title" to "Billing-$loc")) }

      assertEquals("Hello Ada (admin)!", provider.t("greeting", TranslateOptions(values = mapOf("name" to "Ada", "role" to "admin"))))
      assertEquals("1 item", provider.t("items", TranslateOptions(count = 1)))
      assertEquals("3 items", provider.t("items", TranslateOptions(count = 3)))
      assertTrue(provider.exists("greeting"))
      assertFalse(provider.exists("missing.key"))

      // Unregistered locale throws I18nError
      assertFailsWith<I18nError> { provider.setLocale("xx") }

      // No-op addTranslations does not bump revision
      val revBefore = provider.getRevision()
      provider.addTranslations("en", mapOf("greeting" to "Hello {{ name }} ({role})!"))
      assertEquals(revBefore, provider.getRevision())

      // Lazy load runs once + content module reloads before notifying listeners
      val changedTo = mutableListOf<String>()
      val unsub = provider.onLocaleChange { changedTo += it }
      provider.setLocale("ru")
      assertEquals(1, lazyLoads)
      assertEquals("Billing-ru", provider.t("billing.title"))
      assertEquals("2 элемента", provider.t("items", TranslateOptions(count = 2)))
      assertEquals("5 элементов", provider.t("items", TranslateOptions(count = 5)))
      provider.setLocale("en")
      provider.setLocale("ru")
      assertEquals(1, lazyLoads)
      assertEquals(listOf("ru", "en", "ru"), changedTo)
      unsub()

      // CLDR Arabic plural forms
      assertEquals(PluralCategory.Zero, getPluralForm(0, "ar"))
      assertEquals(PluralCategory.Two, getPluralForm(2, "ar"))
      assertEquals(PluralCategory.Few, getPluralForm(5, "ar"))
      assertEquals(PluralCategory.Many, getPluralForm(25, "ar"))

      // Rich messages: portable vs legacy-html with escaping
      val portable = provider.tRich("rich", TranslateOptions(values = mapOf("name" to "Ada")))
      assertEquals("portable", portable.mode)
      assertEquals(1, portable.nodes.size)
      val legacy = provider.tRich("badRich", TranslateOptions(values = mapOf("val" to "<script>")))
      assertEquals("legacy-html", legacy.mode)
      assertTrue("&lt;script&gt;" in legacy.html.orEmpty())
      assertNotNull(legacy.diagnostic)

      // Formatting helpers
      assertEquals("1,234.50", createSimpleI18nProvider("en-US").formatNumber(1234.5, 2))
      assertEquals("", provider.formatNumber(Double.NaN))
      assertEquals("Invalid Date", provider.formatDate(null))
      assertEquals("2 hours ago", provider.formatRelativeTime(-7200.0))
      assertEquals("a, b, and c", provider.formatList(listOf("a", "b", "c"), ListFormatType.Conjunction))
      assertEquals("a or b", provider.formatList(listOf("a", "b"), ListFormatType.Disjunction))

      val reg = Registry()
      assertFalse(reg.hasI18nProvider())
      reg.registerLocaleModule("zhTW", mapOf("ok" to "好"))
      assertTrue(reg.hasI18nProvider())
      assertTrue(reg.getI18nProvider().getLocales().any { it.code == "zh-TW" })
    }

  @Test
  fun themeProviderAndTypedThemesCoverAllTokenCategories() {
    val reg = Registry()
    assertFalse(reg.hasThemeProvider())
    assertNull(reg.getThemeProvider())

    val customLight = createLightTheme(name = "brand", colors = lightColors.copy(primary = "#ff0000"))
    val customDark = createDarkTheme(name = "brand-dark")
    val provider = InMemoryThemeProvider(listOf(customLight, customDark), customLight, serverTheme = customDark)
    reg.setThemeProvider(provider)
    assertTrue(reg.hasThemeProvider())
    assertEquals(customDark, provider.getServerTheme())
    assertEquals(2, provider.getThemes().size)

    val observed = mutableListOf<String>()
    val unsub = provider.subscribe { observed += it.name }
    provider.toggleMode()
    assertEquals(ThemeMode.Dark, provider.getTheme().mode)
    provider.setTheme("brand")
    assertEquals("#ff0000", provider.getTheme().colors.primary)
    assertEquals(listOf("brand-dark", "brand"), observed)
    unsub()

    assertEquals("0px", lightTheme.borderRadius.none)
    assertEquals("9999px", lightTheme.borderRadius.full)
    assertEquals(300, lightTheme.typography.fontWeight.light)
    assertEquals(1.75, lightTheme.typography.lineHeight.relaxed)
    assertEquals("2560px", lightTheme.breakpoints.desktop)
    assertEquals(1080, darkTheme.zIndex.toast)
  }

  @Test
  fun platformCacheDetectionAndCapacitorAppLifecycleWork() =
    runTest {
      resetPlatformCache()
      assertEquals(Platform.IOS, detectPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)"))
      assertEquals(Platform.Electron, detectPlatform("Mozilla/5.0 Electron/31.0"))
      val info = platform(PlatformEnvironment(isDevelopment = true, userAgent = "Electron/31"))
      assertEquals(Platform.Electron, info.platform)
      assertTrue(info.isDevelopment)
      assertTrue(isPlatform(Platform.Electron, Platform.MacOS))
      assertEquals("elec", onPlatform(mapOf(Platform.Electron to { "elec" })) { "other" })
      resetPlatformCache()

      val links = mutableListOf<String>()
      val warnings = mutableListOf<String>()
      var emitUrl: ((String) -> Unit)? = null
      var unsubscribed = false
      var readyCalls = 0
      val app =
        createCapacitorApp(
          CapacitorAppOptions(
            initPush = { error("push unavailable") },
            getLaunchUrl = { "app://launch/42" },
            subscribeUrlOpen = { cb ->
              emitUrl = cb
              { unsubscribed = true }
            },
            onDeepLink = { links += it },
            onWarning = { cat, _ -> warnings += cat },
          ),
        )
      app.onReady { readyCalls++ }
      val state = app.initialize()
      assertTrue(state.ready)
      assertTrue(state.deviceReady)
      assertFalse(state.pushReady)
      assertTrue(state.deepLinksReady)
      assertEquals("app://launch/42", state.launchUrl)
      assertEquals(listOf("push"), warnings)
      assertEquals(1, readyCalls)

      // Post-ready onReady fires immediately
      app.onReady { readyCalls++ }
      assertEquals(2, readyCalls)

      emitUrl?.invoke("app://open/99")
      assertEquals(listOf("app://launch/42", "app://open/99"), links)

      app.destroy()
      assertTrue(unsubscribed)
    }

  @Test
  fun fontsAndIconsExtensionsCoverIconRoleSystemDefaultsAndCssColors() {
    val book = FontBook()
    assertFalse(book.hasFontConfig())
    val resolved = book.getResolvedFontConfig()
    assertEquals(systemSans, resolved[FontRole.Sans])
    assertEquals(systemSerif, resolved[FontRole.Serif])
    assertEquals(systemMono, resolved[FontRole.Mono])
    assertFalse(book.hasFont(FontRole.Sans))

    val iconFont =
      FontDefinition(
        family = "Material Symbols Outlined",
        role = FontRole.Icon,
        fallbacks = listOf("sans-serif"),
        glyphs = FontGlyphs(mapOf("home" to 0xE88A), filledFamily = "Material Symbols Rounded"),
      )
    book.setFontDefinition(iconFont)
    assertTrue(book.hasFont(FontRole.Icon))
    assertEquals(0xE88A, book.getFontDefinition(FontRole.Icon)?.glyphs?.codepoint("home"))
    assertEquals("'Material Symbols Outlined', sans-serif", buildFontFamily(iconFont))
    assertEquals("/fonts/inter.woff2", resolveFontFaceUrl("inter.woff2"))
    assertEquals("/assets/fonts/inter.woff2", resolveFontFaceUrl("inter.woff2", "./assets/fonts/"))
    assertEquals("https://cdn.test/a.woff2", resolveFontFaceUrl("https://cdn.test/a.woff2", "/fonts"))
    assertTrue(isAbsoluteFontFileUrl("https://cdn.test/a.woff2"))
    assertFailsWith<IllegalArgumentException> { book.setFont("@molecule/app-fonts-nonexistent") }

    // Icons
    val reg = Registry()
    assertFalse(reg.hasIconSet())
    assertFailsWith<IllegalStateException> { reg.getIconSet() }
    val stroked =
      IconData(
        paths = listOf(IconPath("M0 0 L10 10", fill = "none", width = 2f, clipRule = "evenodd")),
        viewBox = "0 0 24 24",
        fill = "none",
        stroke = "currentColor",
        strokeWidth = 2f,
        strokeLinecap = "round",
        strokeLinejoin = "round",
      )
    val rawSvg = IconData(paths = emptyList(), viewBox = "0 0 16 16", svg = "<circle cx='8' cy='8' r='6'/>")
    reg.setIconSet(IconSet(mapOf("stroke-icon" to stroked, "raw" to rawSvg)))
    assertTrue(reg.hasIconSet())
    val defaultUrl = reg.getIconDataUrl("stroke-icon")
    assertTrue("%236b7280" in defaultUrl)
    val rgbUrl = reg.getIconDataUrl("stroke-icon", "rgb(10, 20, 30)")
    assertTrue("rgb" in rgbUrl)
    val rawUrl = reg.getIconDataUrl("raw")
    assertTrue("circle" in rawUrl)
    val err = assertFailsWith<NoSuchElementException> { reg.getIcon("does-not-exist") }
    assertTrue("does-not-exist" in err.message.orEmpty())
  }
}
