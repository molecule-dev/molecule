@file:OptIn(kotlin.time.ExperimentalTime::class, kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule

import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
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

class VersionStylingAndPlatformWebTest {
  @Test
  fun semVerParsingComparingBumpingAndRangeChecksMatchContract() {
    val v = requireSemVer("v1.2.3-alpha.1+build.45")
    assertEquals(1, v.major)
    assertEquals(2, v.minor)
    assertEquals(3, v.patch)
    assertEquals(listOf("alpha", "1"), v.prerelease)
    assertEquals(listOf("build", "45"), v.buildMetadata)
    assertEquals("1.2.3-alpha.1+build.45", v.format())

    // Leading zeros or malformed strings are rejected.
    assertNull(parseSemVer("01.2.3"))
    assertNull(parseSemVer("1.2"))
    assertNull(parseSemVer("1.2.3-01"))
    assertNull(parseSemVer("not-a-version"))

    // SemVer 2.0.0 Section 11 precedence.
    assertTrue(compareSemVer("1.0.0-alpha", "1.0.0-alpha.1") < 0)
    assertTrue(compareSemVer("1.0.0-alpha.1", "1.0.0-alpha.beta") < 0)
    assertTrue(compareSemVer("1.0.0-beta", "1.0.0-beta.2") < 0)
    assertTrue(compareSemVer("1.0.0-beta.2", "1.0.0-beta.11") < 0)
    assertTrue(compareSemVer("1.0.0-rc.1", "1.0.0") < 0)
    assertEquals(0, compareSemVer("1.0.0+20130313", "1.0.0+exp.sha"))

    // Bumping.
    assertEquals("2.0.0", requireSemVer("1.2.3").bump(SemVerBump.Major).format())
    assertEquals("1.3.0", requireSemVer("1.2.3").bump(SemVerBump.Minor).format())
    assertEquals("1.2.4", requireSemVer("1.2.3").bump(SemVerBump.Patch).format())
    assertEquals("1.2.3", requireSemVer("1.2.3-alpha.1").bump(SemVerBump.Patch).format())
    assertEquals("1.2.4-beta.0", requireSemVer("1.2.3").bump(SemVerBump.Prerelease, "beta").format())
    assertEquals("1.2.3-alpha.2", requireSemVer("1.2.3-alpha.1").bump(SemVerBump.Prerelease).format())

    // Range evaluation: caret, tilde, comparators, hyphen, wildcards, OR, prerelease gating.
    assertTrue(satisfiesSemVerRange("1.9.9", "^1.2.3"))
    assertFalse(satisfiesSemVerRange("2.0.0", "^1.2.3"))
    assertTrue(satisfiesSemVerRange("0.2.9", "^0.2.3"))
    assertFalse(satisfiesSemVerRange("0.3.0", "^0.2.3"))
    assertTrue(satisfiesSemVerRange("0.0.3", "^0.0.3"))
    assertFalse(satisfiesSemVerRange("0.0.4", "^0.0.3"))
    assertTrue(satisfiesSemVerRange("1.2.9", "~1.2.3"))
    assertFalse(satisfiesSemVerRange("1.3.0", "~1.2.3"))
    assertTrue(satisfiesSemVerRange("2.1.0", "1.2.3 - 2.3.4"))
    assertFalse(satisfiesSemVerRange("2.3.5", "1.2.3 - 2.3.4"))
    assertTrue(satisfiesSemVerRange("1.5.0", "1.x"))
    assertTrue(satisfiesSemVerRange("3.0.0", "^1.0.0 || >=3.0.0"))
    assertFalse(satisfiesSemVerRange("1.3.0-alpha.1", "^1.2.3"))
    assertTrue(satisfiesSemVerRange("1.2.3-alpha.2", ">=1.2.3-alpha.1 <2.0.0"))
  }

  @Test
  fun versionPolicyProviderPollingSwUpdatesAndReleaseNotesMatchContract() =
    runTest {
      val upToDate = evaluateVersionPolicy("2.0.0", VersionPolicy(latestVersion = "2.0.0", minSupportedVersion = "1.5.0"))
      assertEquals(UpdatePolicyStatus.UpToDate, upToDate.status)
      assertFalse(upToDate.isUpdateAvailable)
      assertFalse(upToDate.isForcedUpdate)

      val recommended = evaluateVersionPolicy("1.8.0", VersionPolicy(latestVersion = "2.0.0", minSupportedVersion = "1.5.0"))
      assertEquals(UpdatePolicyStatus.UpdateRecommended, recommended.status)
      assertTrue(recommended.isUpdateAvailable)
      assertFalse(recommended.isForcedUpdate)

      val forcedMin = evaluateVersionPolicy("1.4.9", VersionPolicy(latestVersion = "2.0.0", minSupportedVersion = "1.5.0"))
      assertEquals(UpdatePolicyStatus.UpdateRequired, forcedMin.status)
      assertTrue(forcedMin.isForcedUpdate)

      val forcedFlag = evaluateVersionPolicy("1.9.0", VersionPolicy(latestVersion = "2.0.0", forceUpdate = true))
      assertEquals(UpdatePolicyStatus.UpdateRequired, forcedFlag.status)
      assertTrue(forcedFlag.isForcedUpdate)

      var remoteInfo = VersionInfo(buildId = "b1", version = "1.0.0")
      var fetchError: Exception? = null
      var reloads = 0
      val provider =
        WebVersionProvider(
          fetcher = {
            fetchError?.let { throw it }
            remoteInfo
          },
          onReload = { reloads++ },
          clock = { Instant.parse("2026-12-12T12:00:00Z") },
        )

      val reg = Registry()
      reg.bond(versionKey, provider)
      assertEquals(provider, reg.getProvider(versionKey))

      // Silent initialization when current version is empty.
      assertFalse(provider.checkForUpdates())
      assertEquals("b1", provider.getState().buildId)
      assertEquals("1.0.0", provider.getState().version)
      assertFalse(provider.getState().isUpdateAvailable)

      // Fetch error emits CheckError and returns false without throwing.
      var checkErrors = 0
      provider.on(VersionEvent.CheckError) { checkErrors++ }
      fetchError = RuntimeException("offline")
      assertFalse(provider.checkForUpdates())
      assertEquals(1, checkErrors)
      fetchError = null

      // Periodic polling detects new version with forced update.
      var updateEvents = 0
      provider.on(VersionEvent.UpdateAvailable) { updateEvents++ }
      provider.startPeriodicChecks(this, UpdateCheckOptions(intervalMs = 1000L, immediate = false))
      remoteInfo = VersionInfo(buildId = "b2", version = "2.0.0", minSupportedVersion = "1.5.0")
      advanceTimeBy(1000L)
      runCurrent()
      provider.stopPeriodicChecks()

      assertEquals(1, updateEvents)
      assertTrue(provider.getState().isUpdateAvailable)
      assertTrue(provider.getState().isForcedUpdate)
      // Forced updates cannot be dismissed.
      provider.dismissUpdate()
      assertTrue(provider.getState().isUpdateAvailable)

      // ServiceWorkerUpdateEvent waiting -> applyUpdate posts SKIP_WAITING -> reload once on activation.
      val sw = provider.getServiceWorker()
      assertTrue(sw.register("/service-worker.js"))
      sw.dispatchUpdateEvent(ServiceWorkerUpdateEvent(ServiceWorkerUpdateState.Installed, hasController = true))
      assertTrue(provider.getState().isServiceWorkerWaiting)
      provider.applyUpdate()
      assertEquals(0, reloads)
      assertEquals(mapOf("type" to "SKIP_WAITING"), sw.getPostedMessages().last())
      sw.dispatchUpdateEvent(ServiceWorkerUpdateEvent(ServiceWorkerUpdateState.Activated, hasController = true))
      assertEquals(1, reloads)
      assertFalse(provider.getState().isServiceWorkerWaiting)

      // Release notes commit parsing & summarization.
      assertNull(commitToReleaseNote("2026-12-12T12:00:00Z", "test: add unit test"))
      assertNull(commitToReleaseNote("2026-12-12T12:00:00Z", "feat: hidden", "Release-Note: none"))
      val featNote = commitToReleaseNote("2026-12-12T12:01:00Z", "feat(ui): add dark mode.")!!
      assertEquals(ReleaseNoteType.Feat, featNote.type)
      assertEquals("Add dark mode", featNote.text)
      val fixNote = commitToReleaseNote("2026-12-12T12:02:00Z", "fix: resolve crash")!!
      val perfNote = commitToReleaseNote("2026-12-12T12:03:00Z", "perf: faster list")!!

      val singleSummary = summarizeReleaseNotes(ReleaseNotes(entries = listOf(featNote)), since = "2026-12-12T12:00:00Z")
      assertEquals("Add dark mode", singleSummary)

      val multiNotes = ReleaseNotes(entries = listOf(featNote, fixNote, perfNote))
      assertEquals(
        "1 new feature, 1 bug fixed, and performance improvements",
        summarizeReleaseNotes(multiNotes, since = "2026-12-12T12:00:00Z"),
      )
      assertEquals(
        "1 feature, 1 fix, faster",
        summarizeReleaseNotes(multiNotes, since = "2026-12-12T12:00:00Z", compact = true),
      )

      val swTemplate =
        generateServiceWorkerTemplate(
          ServiceWorkerTemplateOptions(pushNotifications = true, maxImageCacheEntries = 75, imageCacheExtensions = listOf("webp")),
        )
      assertTrue("WINDOW_FOCUSED" in swTemplate)
      assertTrue("maxEntries: 75" in swTemplate)
      assertTrue("png|webp" in swTemplate)

      provider.destroy()
    }

  @Test
  fun stylingCoreTailwindMergeCvaResponsiveAndThemeTokensMatchContract() {
    val previousMerger = getClassMerger()
    try {
      setClassMerger(null)
      assertEquals("a b c", cx("a", null, false, listOf("b", mapOf("c" to true, "d" to false))))
      assertEquals("px-2 px-4", cn("px-2", "px-4"))

      val provider = setupTailwindStyling()
      val reg = Registry()
      reg.bond(stylingKey, provider)
      assertEquals("tailwind", reg.getProvider(stylingKey).name)

      // Tailwind conflict resolution: last wins, shorthand vs longhand, modifier scoping, display trap.
      assertEquals("px-4", cn("px-2", "px-4"))
      assertEquals("p-4 px-2", cn("p-4", "px-2"))
      assertEquals("p-4", cn("px-2", "p-4"))
      assertEquals("flex", cn("hidden", "flex"))
      assertEquals("hidden md:flex", cn("flex", "hidden md:flex"))
      assertEquals("text-lg text-blue-500", cn("text-sm", "text-red-500", "text-lg", "text-blue-500"))
      assertEquals("px-2 md:px-4", cn("px-2", "md:px-4"))
      assertEquals("bg-[url(https://a.com)]", cn("bg-red-500", "bg-[url(https://a.com)]"))

      // Mode marker toggles dark/light mutually exclusively.
      val root = MutableStyleModeRoot()
      applyStyleMode(root, "dark")
      assertTrue(root.hasClass("dark"))
      assertFalse(root.hasClass("light"))
      applyStyleMode(root, "light")
      assertFalse(root.hasClass("dark"))
      assertTrue(root.hasClass("light"))

      // CVA with defaults and compound variants.
      val chip =
        cva(
          base = "inline-flex px-2",
          config =
            CvaConfig(
              variants =
                mapOf(
                  "tone" to mapOf("primary" to "bg-primary text-white", "neutral" to "bg-gray-100 text-gray-900"),
                  "size" to mapOf("sm" to "text-xs", "lg" to "text-lg px-4"),
                ),
              defaultVariants = mapOf("tone" to "primary", "size" to "sm"),
              compoundVariants =
                listOf(
                  CvaCompoundVariant(mapOf("tone" to "primary", "size" to "lg"), "font-bold"),
                ),
            ),
        )
      assertEquals("inline-flex px-2 bg-primary text-white text-xs", chip())
      assertEquals("inline-flex bg-primary text-white text-lg px-4 font-bold", chip(mapOf("size" to "lg")))

      // Responsive & state helpers + Tailwind presets.
      assertEquals("hidden md:block", showAtBreakpoint(StyleBreakpoint.Md))
      assertEquals("block lg:hidden", hideAtBreakpoint(StyleBreakpoint.Lg))
      assertEquals("dark:bg-black dark:text-white", darkClasses("bg-black", "text-white"))
      assertEquals("hover:underline", hoverClasses("underline"))
      assertEquals("focus:ring-2", focusClasses("ring-2"))
      assertEquals("active:scale-95", activeClasses("scale-95"))
      assertEquals("disabled:opacity-50", disabledClasses("opacity-50"))
      assertEquals("group-hover:text-primary", groupHoverClasses("text-primary"))
      assertEquals("text-sm md:text-lg", responsiveClasses("text-sm", null, "md:text-lg"))

      val dangerBtn = tailwindButtonClasses(mapOf("variant" to "danger", "size" to "lg"), extraClass = "px-8")
      assertTrue("bg-error" in dangerBtn)
      assertTrue("px-8" in dangerBtn)
      assertFalse("px-6" in dangerBtn)
      assertTrue("border-error" in tailwindInputClasses(mapOf("variant" to "error")))
      assertTrue("shadow-lg" in tailwindCardClasses(mapOf("variant" to "elevated")))
      assertTrue("text-success" in tailwindBadgeClasses(mapOf("variant" to "success")))

      // CSS variables and Tailwind theme.extend mapping.
      assertEquals("border-radius", camelToKebab("borderRadius"))
      assertEquals("primary-dark", camelToKebab("primaryDark"))
      val sampleTheme =
        buildJsonObject {
          put(
            "colors",
            buildJsonObject {
              put("background", "#ffffff")
              put("backgroundSecondary", "#f5f5f5")
              put("backgroundTertiary", "#eeeeee")
              put("surface", "#ffffff")
              put("surfaceSecondary", "#fafafa")
              put("text", "#111111")
              put("textSecondary", "#555555")
              put("textTertiary", "#888888")
              put("textInverse", "#ffffff")
              put("primary", "#2563eb")
              put("primaryLight", "#60a5fa")
              put("primaryDark", "#1d4ed8")
              put("secondary", "#64748b")
              put("secondaryLight", "#94a3b8")
              put("secondaryDark", "#475569")
              put("success", "#16a34a")
              put("successLight", "#86efac")
              put("warning", "#d97706")
              put("warningLight", "#fcd34d")
              put("error", "#dc2626")
              put("errorLight", "#fca5a5")
              put("info", "#0284c7")
              put("infoLight", "#7dd3fc")
              put("overlay", "rgba(0,0,0,0.5)")
              put("border", "#e2e8f0")
              put("borderSecondary", "#cbd5e1")
              put("borderFocus", "#2563eb")
            },
          )
          put(
            "spacing",
            buildJsonObject {
              put("xs", "4px")
              put("sm", "8px")
              put("md", "16px")
              put("lg", "24px")
              put("xl", "32px")
              put("xxl", "48px")
              put("xxxl", "64px")
            },
          )
          put(
            "borderRadius",
            buildJsonObject {
              put("none", "0px")
              put("sm", "4px")
              put("md", "8px")
              put("lg", "12px")
              put("xl", "16px")
              put("full", "9999px")
            },
          )
          put(
            "shadows",
            buildJsonObject {
              put("none", "none")
              put("sm", "0 1px 2px #0001")
              put("md", "0 2px 4px #0002")
              put("lg", "0 4px 8px #0003")
              put("xl", "0 8px 16px #0004")
            },
          )
          put(
            "transitions",
            buildJsonObject {
              put("fast", "150ms ease")
              put("normal", "250ms ease")
              put("slow", "400ms ease")
            },
          )
          put(
            "zIndex",
            buildJsonObject {
              put("hide", -1)
              put("base", 0)
              put("dropdown", 10)
              put("sticky", 20)
              put("fixed", 30)
              put("modal", 40)
              put("popover", 50)
              put("tooltip", 60)
              put("toast", 70)
            },
          )
          put(
            "typography",
            buildJsonObject {
              put(
                "fontFamily",
                buildJsonObject {
                  put("sans", "Inter")
                  put("serif", "Georgia")
                  put("mono", "JetBrains Mono")
                },
              )
              put(
                "fontSize",
                buildJsonObject {
                  put("xs", "0.75rem")
                  put("sm", "0.875rem")
                  put("base", "1rem")
                  put("lg", "1.125rem")
                  put("xl", "1.25rem")
                  put("2xl", "1.5rem")
                  put("3xl", "1.875rem")
                  put("4xl", "2.25rem")
                  put("5xl", "3rem")
                },
              )
              put(
                "fontWeight",
                buildJsonObject {
                  put("light", 300)
                  put("normal", 400)
                  put("medium", 500)
                  put("semibold", 600)
                  put("bold", 700)
                },
              )
              put(
                "lineHeight",
                buildJsonObject {
                  put("tight", 1.25)
                  put("normal", 1.5)
                  put("relaxed", 1.75)
                },
              )
            },
          )
        }
      val cssVars = themeToCssVariables(sampleTheme)
      assertEquals("#1d4ed8", cssVars["--color-primary-dark"])
      assertEquals("16px", cssVars["--spacing-md"])
      assertEquals("1rem", cssVars["--font-size-base"])
      assertTrue("--color-primary: #2563eb;" in formatCssVariablesBlock(cssVars))

      val tw = themeToTailwindConfig(sampleTheme)
      assertEquals(
        "#2563eb",
        tw["colors"]
          ?.jsonObject
          ?.get("primary")
          ?.jsonObject
          ?.get("DEFAULT")
          ?.jsonPrimitive
          ?.contentOrNull,
      )
      assertEquals(
        "48px",
        tw["spacing"]
          ?.jsonObject
          ?.get("2xl")
          ?.jsonPrimitive
          ?.contentOrNull,
      )
      assertEquals(
        "150ms",
        tw["transitionDuration"]
          ?.jsonObject
          ?.get("fast")
          ?.jsonPrimitive
          ?.contentOrNull,
      )
      assertEquals(
        "40",
        tw["zIndex"]
          ?.jsonObject
          ?.get("modal")
          ?.jsonPrimitive
          ?.contentOrNull,
      )
    } finally {
      setClassMerger(previousMerger)
    }
  }

  @Test
  fun uiShowcaseSpecsCartesianProductAndRegistryMatchContract() {
    assertEquals(45, SHOWCASE_COMPONENTS.size)
    assertEquals(8, SHOWCASE_COMPONENTS.count { it.frameworks != null })
    assertEquals(listOf(emptyMap<String, Any>()), generateShowcaseCombinations(emptyMap()))
    assertEquals(emptyList<Map<String, Any>>(), generateShowcaseCombinations(mapOf("a" to listOf(1), "b" to emptyList())))
    val product = generateShowcaseCombinations(linkedMapOf("variant" to listOf("solid", "outline"), "size" to listOf("sm", "md", "lg")))
    assertEquals(6, product.size)
    assertEquals(mapOf("variant" to "solid", "size" to "sm"), product.first())
    assertEquals(mapOf("variant" to "outline", "size" to "lg"), product.last())

    val registry = ShowcaseRegistry()
    assertEquals(8, registry.sections().size)
    assertEquals(45, registry.specsForFramework("react").size)
    assertEquals(37, registry.specsForFramework("kotlin-native").size)
    assertTrue(registry.totalVariantCount() > 200)
    assertEquals(listOf("buttons"), registry.filterSections("ConfirmButton").map { it.id })
  }

  @Test
  fun defaultI18nControllerCatalogPrecedenceStorageAndPruningMatchContract() =
    runTest {
      assertEquals(80, LANGUAGE_DEFINITIONS.size)
      assertEquals(setOf("ar", "fa", "he", "ur"), LANGUAGE_DEFINITIONS.filter { it.direction == TextDirection.Rtl }.map { it.code }.toSet())
      assertTrue(LANGUAGE_DEFINITIONS.any { it.code == "es-MX" })
      assertTrue(LANGUAGE_DEFINITIONS.any { it.code == "zh-TW" })

      assertEquals("zh-TW", normalizeLocaleExportName("zhTW"))
      assertEquals("es-MX", normalizeLocaleExportName("esMX"))
      assertEquals("fr", normalizeLocaleExportName("fr"))
      assertNull(normalizeLocaleExportName("registerLocales"))

      assertFailsWith<IllegalArgumentException> {
        DefaultI18nController(DefaultI18nOptions(primaryLocale = "xx-INVALID", primaryUi = mapOf("k" to "v")))
      }

      val storage = MemoryStorage()
      val controller =
        DefaultI18nController(
          DefaultI18nOptions(
            primaryLocale = "en",
            primaryCommon = mapOf("common.ok" to "OK", "app.title" to "Common Title"),
            primaryUi = mapOf("app.title" to "App Title", "greet" to "Hello {{name}}"),
            packageLocales =
              listOf(
                mapOf(
                  "en" to mapOf("app.title" to "Pkg Title", "auth.login" to "Log in"),
                  "zhTW" to mapOf("auth.login" to "SignInZH"),
                  "types" to mapOf("notLocale" to 123),
                ),
              ),
            packageLocaleLoaders =
              listOf(
                { code -> if (code == "ar") mapOf("auth.login" to "PkgAR", "only.pkg" to "FromPkg") else null },
                { throw RuntimeException("broken companion bond") },
              ),
            commonLoader = { code -> if (code == "ar") mapOf("common.ok" to "CommonAR", "auth.login" to "CommonLogin") else emptyMap() },
            lazyLoadUi = { code ->
              when (code) {
                "ar" -> mapOf("app.title" to "AppAR", "auth.login" to "AppLoginAR")
                "zh-TW" -> mapOf("app.title" to "AppZHTW")
                else -> emptyMap()
              }
            },
            supportedLocales = listOf("ar", "zh-TW", "fr"),
            storage = storage,
          ),
        )

      // Primary is always included; app UI wins over eager packageLocales and common.
      assertEquals(setOf("en", "ar", "zh-TW", "fr"), controller.getLocales().map { it.code }.toSet())
      assertEquals("App Title", controller.translate("app.title"))
      assertEquals("Log in", controller.translate("auth.login"))
      assertEquals("OK", controller.translate("common.ok"))
      assertEquals("Hello Ada", controller.translate("greet", values = mapOf("name" to "Ada")))

      // Switching to RTL locale merges common < package < app UI and persists to storage.
      val changed = mutableListOf<String>()
      controller.onLocaleChange { changed.add(it) }
      controller.setLocale("ar")
      assertEquals(TextDirection.Rtl, controller.getDirection())
      assertEquals("CommonAR", controller.translate("common.ok"))
      assertEquals("FromPkg", controller.translate("only.pkg"))
      assertEquals("AppLoginAR", controller.translate("auth.login"))
      assertEquals("ar", storage.get("molecule-locale"))
      assertEquals(listOf("ar"), changed)

      // Pruning removes locales with empty lazyLoadUi ("fr") while keeping "ar" and "zh-TW".
      controller.pruneUnsupportedLocales()
      assertEquals(setOf("en", "ar", "zh-TW"), controller.getLocales().map { it.code }.toSet())

      // New controller restores persisted locale from storage.
      val restored =
        DefaultI18nController(
          DefaultI18nOptions(
            primaryLocale = "en",
            primaryUi = mapOf("k" to "en"),
            lazyLoadUi = { if (it == "ar") mapOf("k" to "ar") else emptyMap() },
            supportedLocales = listOf("ar"),
            storage = storage,
          ),
        )
      assertTrue(restored.restoreSavedLocale())
      assertEquals("ar", restored.getLocale())
    }

  @Test
  fun marginNotesHtmlRowsRenderingAnchorsAndXssSanitizationMatchContract() {
    assertEquals("&lt;a href=&quot;x&quot;&gt;a &amp; &#39;b&#39;&lt;/a&gt;", escapeHtml("<a href=\"x\">a & 'b'</a>"))

    val kinds =
      listOf(
        HtmlMarginNoteKind(id = "summary", label = "Summary", defaultOn = true, panel = HtmlMarginNotePanelMode.Follow),
        HtmlMarginNoteKind(id = "prompt", label = "Prompt", defaultOn = false, panel = HtmlMarginNotePanelMode.Tap, accent = "#ff5500"),
      )
    assertEquals(listOf("summary"), defaultShownMarginNoteKinds(kinds))

    val notes =
      listOf(
        HtmlMarginNote(id = "s1", kind = "summary", label = "Overview", html = "<p>Safe</p><script>alert(1)</script>"),
        HtmlMarginNote(id = "p1", kind = "prompt", html = "<a href=\"javascript:evil()\" onclick=\"bad()\">Prompt text</a>"),
        HtmlMarginNote(id = "p2", kind = "prompt", html = "<a href=\"javascript:evil()\" onclick=\"bad()\">Prompt text</a>"),
        HtmlMarginNote(id = "s2", kind = "summary", html = "<p>Next section</p>"),
      )
    val blocks =
      listOf(
        HtmlMarginNotesBlock(id = "b1", html = "<p>Para 1</p>", noteIds = listOf("s1", "p1"), marked = true),
        HtmlMarginNotesBlock(id = "b2", html = "<p>Para 2</p>", noteIds = listOf("s1", "p2")),
        HtmlMarginNotesBlock(id = "b3", html = "<p>Para 3</p>", noteIds = listOf("p2", "s2")),
      )

    // Repeated consecutive note p1/p2 merges to p1; tap-only kind does not pull b3 into row 1!
    val rows = buildHtmlMarginNoteRows(blocks, notes, kinds)
    assertEquals(2, rows.size)
    assertEquals(listOf("b1", "b2"), rows[0].blocks.map { it.id })
    assertEquals(listOf("b3"), rows[1].blocks.map { it.id })
    assertEquals(listOf("s1", "p1"), rows[0].notes.map { it.id })
    assertEquals(listOf("s2"), rows[1].notes.map { it.id })

    val rendered =
      renderHtmlMarginNotes(
        RenderMarginNotesOptions(blocks = blocks, notes = notes, kinds = kinds, markLabel = "Edited"),
      )
    assertTrue(rendered.hasNotes)
    assertFalse("<script" in rendered.html)
    assertFalse("onclick" in rendered.html)
    assertFalse("javascript:" in rendered.html)
    assertTrue("role=\"img\" aria-label=\"Edited\"" in rendered.html)
    assertTrue("data-mol-id=\"margin-notes-switches-side\"" in rendered.switchesHtml)
    assertTrue("data-mol-id=\"margin-notes-bar\"" in rendered.html)
    assertTrue("<div data-mn-block=\"b1\"" in rendered.html)
    assertFalse("<div data-mn-block id=" in rendered.html)

    val anchors = extractMarginNoteAnchors(rendered.html)
    assertEquals(3, anchors.size)
    assertEquals(MarginNoteAnchor("b1", listOf("s1", "p1"), marked = true), anchors[0])
    assertEquals(MarginNoteAnchor("b2", listOf("s1", "p1"), marked = false), anchors[1])

    val noNotes = renderHtmlMarginNotes(RenderMarginNotesOptions(blocks = listOf(HtmlMarginNotesBlock("b0", "<p>Plain</p>"))))
    assertFalse(noNotes.hasNotes)
    assertEquals("", noNotes.switchesHtml)
    assertFalse("data-mn-gutter" in noNotes.html)

    val injected = injectMarginNoteAnnotations("<p id=\"p-1\">Hi</p><script>x()</script>", mapOf("p-1" to listOf("n1", "n2")))
    assertFalse("<script" in injected)
    assertTrue("data-mn-notes=\"n1 n2\"" in injected)
    assertTrue("<style data-mn-style>" in marginNotesStyleTag())
  }

  @Test
  fun pwaDefaultServiceWorkerDefaultAndViteConfigDefaultMatchContract() =
    runTest {
      // PWA manifest + install prompt controller + update lifecycle controller.
      val manifestJson =
        generatePwaManifestJson(
          PwaManifest(name = "Acme App", description = "Fast app", themeColor = "#112233"),
        )
      val manifestObj = Json.parseToJsonElement(manifestJson).jsonObject
      assertEquals("Acme App", manifestObj["name"]?.jsonPrimitive?.contentOrNull)
      assertEquals("standalone", manifestObj["display"]?.jsonPrimitive?.contentOrNull)
      assertEquals(3, manifestObj["icons"]?.jsonArray?.size)

      val installer = PwaInstallController()
      assertFalse(installer.canInstall())
      assertEquals(PwaInstallOutcome.Unavailable, installer.promptInstall())
      installer.captureBeforeInstallPrompt { PwaInstallOutcome.Accepted }
      assertTrue(installer.canInstall())
      assertEquals(PwaInstallOutcome.Accepted, installer.promptInstall())
      assertTrue(installer.isInstalled())
      assertFalse(installer.canInstall())

      // DEV / iframe guard prevents registration.
      assertFalse(DefaultPwaController(isDev = true).register())
      assertFalse(DefaultPwaController(isInIframe = true).register())

      var swRegistered = 0
      var skipWaits = 0
      var focusMsgs = 0
      var reloads = 0
      var recoveries = 0
      val pwa =
        DefaultPwaController(
          hasInitialController = false,
          onRegisterSw = { swRegistered++ },
          onSkipWaiting = { skipWaits++ },
          onPostFocusMessage = { focusMsgs++ },
          onUnregisterAndReload = { recoveries++ },
          onReload = { reloads++ },
        )
      assertTrue(pwa.register())
      assertFalse(pwa.register()) // idempotent
      assertEquals(1, swRegistered)

      // First-visit controllerchange claims without reloading.
      pwa.onControllerChange()
      assertEquals(0, reloads)
      pwa.onWindowFocus()
      assertEquals(1, focusMsgs)

      // Update banner full vs compact overflow selection + confirmUpdate.
      pwa.onNeedRefresh(UpdateSummary("3 new features and 2 bugs fixed", "3 features, 2 fixes"))
      assertTrue(pwa.bannerState().visible)
      assertEquals("3 new features and 2 bugs fixed", pwa.bannerState().displayedSummary(400, 220))
      assertEquals("3 features, 2 fixes", pwa.bannerState().displayedSummary(200, 220))
      pwa.confirmUpdate()
      assertTrue(pwa.bannerState().busy)
      assertEquals(1, skipWaits)

      // Subsequent controllerchange reloads at most once.
      pwa.onControllerChange()
      pwa.onControllerChange()
      assertEquals(1, reloads)

      pwa.onFatalError(hasPendingWorker = false)
      assertEquals(0, recoveries)
      pwa.onFatalError(hasPendingWorker = true)
      assertEquals(1, recoveries)

      // Service worker default routing & SKIP_WAITING.
      assertEquals("/app/index.html", resolveSwNavigationFallback("https://host.test/app/"))
      assertEquals("/index.html", resolveSwNavigationFallback("not-a-url"))
      val sw =
        DefaultServiceWorkerController(
          manifest = listOf(SwPrecacheEntry("/app/index.html", "rev1"), SwPrecacheEntry("/app/main.js", "rev2")),
          options = DefaultServiceWorkerOptions(scope = "https://host.test/app/", origin = "https://host.test", imageCacheMaxEntries = 60),
        )
      assertEquals("/app/index.html", sw.navigationFallback)
      assertEquals(
        "precache",
        sw.matchRequest(SwFetchRequest("https://host.test/app/main.js", "https://host.test", "/app/main.js"))?.handlerType,
      )
      assertEquals(
        "/app/index.html",
        sw
          .matchRequest(
            SwFetchRequest("https://host.test/app/dashboard", "https://host.test", "/app/dashboard", mode = "navigate"),
          )?.fallbackUrl,
      )
      assertNull(sw.matchRequest(SwFetchRequest("https://host.test/_internal", "https://host.test", "/_internal", mode = "navigate")))
      assertNull(sw.matchRequest(SwFetchRequest("https://host.test/file.pdf", "https://host.test", "/file.pdf", mode = "navigate")))
      val imgMatch = sw.matchRequest(SwFetchRequest("https://host.test/pic.WEBP", "https://host.test", "/pic.WEBP"))
      assertEquals(SwCacheStrategy.StaleWhileRevalidate, imgMatch?.strategy)
      assertEquals(60, imgMatch?.maxEntries)
      assertNull(sw.matchRequest(SwFetchRequest("https://other.test/pic.png", "https://other.test", "/pic.png")))
      assertTrue(sw.handleMessage("SKIP_WAITING"))
      assertFalse(sw.handleMessage("OTHER"))
      assertEquals(1, sw.skipWaitingCount())

      // Vite config default (standalone vs sandbox, proxy, dedupe, optimizeDeps, globs, sourcemap, push-sw).
      val branding = ViteConfigBranding("My App", "Desc", "#336699")
      val standalone =
        createDefaultViteConfig(
          branding,
          ViteConfigOptions(
            installedMoleculePackages = listOf("@molecule/app-ui", "@molecule/app-locales-common"),
            declaredLocalePackages = listOf("@molecule/app-locales-common"),
            declaredOptimizeIncludes = listOf("howler"),
            env = ViteConfigEnv(inMoleculeSandbox = false, viteAllowedHosts = "myapp.test"),
          ),
        )
      assertEquals("localhost", standalone.server.host)
      assertFalse(standalone.server.allowAllHosts)
      assertEquals(listOf("localhost", ".localhost", "myapp.test"), standalone.server.allowedHosts)
      assertTrue(standalone.server.fsStrict)
      assertFalse(standalone.server.watchUsePolling)
      assertEquals("?1", standalone.server.headers["Origin-Agent-Cluster"])
      assertEquals("?1", standalone.preview.headers["Origin-Agent-Cluster"])
      assertEquals(false, standalone.server.proxy["/api"]?.changeOrigin)
      assertEquals(true, standalone.server.proxy["/socket.io"]?.ws)
      assertTrue("@molecule/app-ui" in standalone.optimizeDepsExclude)
      assertFalse("@molecule/app-locales-common" in standalone.optimizeDepsExclude)
      assertTrue("@molecule/app-locales-common" in standalone.optimizeDepsInclude)
      assertTrue("howler" in standalone.optimizeDepsInclude)
      assertTrue(FRAMEWORK_RUNTIME_PACKAGES.all { it in standalone.dedupe })

      val sandbox =
        createFrameworkViteConfig(
          branding,
          ViteConfigOptions(
            frameworkPlugins = listOf("sveltekit"),
            svelteKit = true,
            manualChunks = mapOf("vendor" to listOf("svelte")),
            env =
              ViteConfigEnv(
                inMoleculeSandbox = true,
                viteApiUrl = "https://api.prod.example.com/api",
                viteCacheDir = "/tmp/vite-cache",
              ),
          ),
        )
      assertEquals("0.0.0.0", sandbox.server.host)
      assertTrue(sandbox.server.allowAllHosts)
      assertFalse(sandbox.server.fsStrict)
      assertTrue(sandbox.server.watchUsePolling)
      assertEquals(500, sandbox.server.watchIntervalMs)
      assertEquals("https://api.prod.example.com", sandbox.server.proxy["/api"]?.target)
      assertEquals(true, sandbox.server.proxy["/api"]?.changeOrigin)
      assertTrue("molecule:sveltekit-static-site" in sandbox.plugins)

      val serialized = Json.parseToJsonElement(serializeViteConfigToJson(sandbox)).jsonObject
      assertEquals("/tmp/vite-cache", serialized["cacheDir"]?.jsonPrimitive?.contentOrNull)
      assertNotNull(serialized["build"]?.jsonObject?.get("manualChunks"))

      val wasmGlob = globToRegExp("**/sqlite3-*.{wasm,js}")
      assertTrue(wasmGlob.matches("assets/sqlite3-abc.wasm"))
      assertTrue(wasmGlob.matches("sqlite3-1.js"))
      assertFalse(wasmGlob.matches("assets/other.css"))

      assertTrue(isMoleculePackageScript("/repo/node_modules/@molecule/app-ui/dist/index.js"))
      assertFalse(isMoleculePackageScript("/repo/node_modules/@molecule/app-ui/node_modules/lodash/index.js"))
      assertEquals("export const x = 1\n", stripSourceMappingUrl("export const x = 1\n//# sourceMappingURL=index.js.map"))

      assertEquals("/inbox/1", sanitizePushNotificationHref("/inbox/1"))
      assertEquals("https://molecule.dev/go", sanitizePushNotificationHref("https://molecule.dev/go"))
      assertEquals("/", sanitizePushNotificationHref("//evil.test/phish"))
      assertEquals("/", sanitizePushNotificationHref("javascript:alert(1)"))

      val flatPush = normalizePushSwPayload("""{"title":"Alert","body":"Done","href":"/tasks/5","suppressWhenFocused":true}""")!!
      assertEquals("Alert", flatPush.title)
      assertEquals("Done", flatPush.body)
      assertEquals("/tasks/5", flatPush.href)
      assertTrue(flatPush.suppressWhenFocused)

      val nestedPush = normalizePushSwPayload("""{"title":"Nested","options":{"body":"Hi","data":{"href":"//bad.host"}}}""")!!
      assertEquals("Nested", nestedPush.title)
      assertEquals("Hi", nestedPush.body)
      assertEquals("/", nestedPush.href)

      assertEquals("Plain text push", normalizePushSwPayload("Plain text push")?.title)
    }
}
