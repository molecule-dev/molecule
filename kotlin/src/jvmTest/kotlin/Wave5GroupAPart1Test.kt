package dev.molecule

import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.unit.dp
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import androidx.compose.ui.input.key.Key as ComposeKey

@OptIn(ExperimentalTestApi::class)
class Wave5GroupAPart1Test {
  @get:Rule
  val compose = createComposeRule()

  private fun screen(content: @androidx.compose.runtime.Composable () -> Unit) {
    val theme = runBlocking { Res.readBytes("files/themes.json").decodeToString() }
    val tokens =
      Tokens(
        Json
          .parseToJsonElement(theme)
          .jsonArray
          .first()
          .jsonObject,
      )
    val strings = runBlocking { loadStrings("en") }
    compose.setContent {
      CompositionLocalProvider(LocalTokens provides tokens, LocalStrings provides strings) {
        MaterialTheme {
          Column(Modifier.verticalScroll(rememberScrollState())) {
            content()
          }
        }
      }
    }
  }

  // 1. analytics-{angular,react,solid,svelte,vue}
  @Test
  fun analyticsProviderRouteListenerTrackOnMountTrackClickAndDashboard() {
    val pages = mutableListOf<AnalyticsPage>()
    val events = mutableListOf<AnalyticsEvent>()
    val provider =
      object : AnalyticsProvider {
        override suspend fun identify(user: AnalyticsUser) = Unit

        override suspend fun track(event: AnalyticsEvent) {
          events.add(event)
        }

        override suspend fun page(view: AnalyticsPage) {
          pages.add(view)
        }

        override suspend fun group(
          id: String,
          traits: JsonObject,
        ) = Unit

        override suspend fun reset() = Unit

        override suspend fun flush() = Unit
      }

    val funnel =
      listOf(
        AnalyticsFunnelStage("visit", "Visits", 200),
        AnalyticsFunnelStage("signup", "Signups", 80),
        AnalyticsFunnelStage("paid", "Paid", 20, Tone.Success),
      )
    assertEquals(listOf(100.0, 40.0, 10.0), computeFunnelConversion(funnel))
    assertEquals(emptyList(), computeFunnelConversion(emptyList()))

    var route by mutableStateOf("/dashboard")
    var clicked = 0
    screen {
      MoleculeAnalyticsProvider(provider) {
        MoleculeAnalyticsRouteListener(pathname = route, search = "?range=7d")
        MoleculeTrackOnMount("dashboard.viewed", buildJsonObject { put("section", "overview") })
        MoleculeTrackClick("cta.export", onClick = { clicked++ }) {
          Text("Export Report")
        }
        MoleculeAnalyticsDashboard(
          title = "Revenue Analytics",
          metrics =
            listOf(
              AnalyticsMetricItem("mrr", "MRR", "$12,400", deltaPct = 14.5, caption = "Last 30 days"),
              AnalyticsMetricItem("churn", "Churn", "1.8%", deltaPct = -0.4),
            ),
          funnel = funnel,
        )
      }
    }

    compose.waitUntil(timeoutMillis = 2000) {
      pages.size == 1 && events.any { it.name == "dashboard.viewed" }
    }
    assertEquals("/dashboard?range=7d", pages.first().path)
    compose.onNodeWithText("Revenue Analytics").assertIsDisplayed()
    compose.onNodeWithText("$12,400").assertIsDisplayed()
    compose.onNodeWithText("Visits (200)").assertIsDisplayed()
    compose.onNodeWithText("40.0%").assertIsDisplayed()

    compose.onNodeWithText("Export Report").performClick()
    compose.waitUntil(timeoutMillis = 2000) { events.any { it.name == "cta.export" } }
    assertEquals(1, clicked)

    route = "/billing"
    compose.waitUntil(timeoutMillis = 2000) { pages.size == 2 }
    assertEquals("/billing", pages.last().name)
  }

  // 2. billing-{angular,react,solid,svelte,vue}
  @Test
  fun billingHelpersStatusBadgeAndOverviewCancelUpgradeFlow() {
    assertEquals("Max projects", humanizeBillingLimitKey("maxProjects"))
    assertEquals("Can invite", humanizeBillingLimitKey("can_invite"))
    assertEquals("1,500", formatBillingLimitValue(1500))
    assertEquals("Unlimited", formatBillingLimitValue(999_999))
    assertEquals("✓", formatBillingLimitValue(true))
    assertEquals("—", formatBillingLimitValue(false))
    assertEquals("—", formatBillingLimitValue(null))
    assertEquals(2999L, parsePriceCents("$29.99"))
    assertEquals(0L, parsePriceCents("Free"))
    assertTrue(isSafeBillingRedirectUrl("/login"))
    assertTrue(isSafeBillingRedirectUrl("https://checkout.stripe.com/session"))
    assertFalse(isSafeBillingRedirectUrl("//evil.example"))
    assertFalse(isSafeBillingRedirectUrl("javascript:alert(1)"))

    val tiers =
      listOf(
        PricingBillingTier("free", "Free", listOf(BillingTierPrice(BillingInterval.Monthly, "$0", null))),
        PricingBillingTier("starter", "Starter", listOf(BillingTierPrice(BillingInterval.Monthly, "$15", "p_s"))),
        PricingBillingTier("pro", "Pro", listOf(BillingTierPrice(BillingInterval.Monthly, "$49", "p_p"))),
      )
    assertEquals("pro", autoSelectPopularTierKey(tiers, BillingInterval.Monthly))
    assertEquals(listOf("free", "pro", "starter"), centerPopularBillingTier(tiers, "pro").map { it.key })

    var upgraded = 0
    var canceled = 0
    var updatedPayment = 0
    var downloadedId: String? = null
    val status =
      BillingSubscriptionStatus(
        planKey = "pro",
        category = "Active",
        name = "Pro Plan",
        limits = mapOf("maxProjects" to 10, "apiAccess" to true),
        isFree = false,
        expiresAt = "2027-01-01",
        autoRenews = true,
      )
    screen {
      MoleculeBillingSubscriptionBadge(status = status, showCancel = true, onCancel = { canceled++ })
      MoleculeBillingOverview(
        status = status,
        paymentMethod = BillingPaymentMethod("Visa", "4242", 8, 2028),
        invoices = listOf(BillingInvoice("inv-101", "2026-12-01", "$49.00", "Paid", "/inv-101.pdf")),
        onUpgrade = { upgraded++ },
        onCancelSubscription = { canceled++ },
        onUpdatePaymentMethod = { updatedPayment++ },
        onDownloadInvoice = { downloadedId = it.id },
      )
    }

    compose.onNodeWithText("Visa •••• 4242 (08/2028)").assertIsDisplayed()
    compose.onNodeWithText("Max projects").assertIsDisplayed()
    compose.onNodeWithText("Upgrade plan").performScrollTo().performClick()
    assertEquals(1, upgraded)
    compose.onNodeWithText("Update payment method").performScrollTo().performClick()
    assertEquals(1, updatedPayment)
    compose.onNodeWithText("Download").performScrollTo().performClick()
    assertEquals("inv-101", downloadedId)
    compose.onNodeWithText("Cancel subscription").performScrollTo().performClick()
    compose.onNodeWithText("Confirm cancellation").performClick()
    assertEquals(1, canceled)
  }

  // 3. pricing-page-{angular,react,solid,svelte,vue}
  @Test
  fun pricingPageIntervalTogglePopularTierSelectionAndComparisonMatrix() {
    val tiers =
      listOf(
        PricingBillingTier(
          key = "free",
          name = "Free",
          prices =
            listOf(
              BillingTierPrice(BillingInterval.Monthly, "$0", null),
              BillingTierPrice(BillingInterval.Annual, "$0", null),
            ),
          limits = mapOf("maxSeats" to 1),
        ),
        PricingBillingTier(
          key = "pro",
          name = "Pro",
          prices =
            listOf(
              BillingTierPrice(BillingInterval.Monthly, "$30", "price_pro_m"),
              BillingTierPrice(BillingInterval.Annual, "$300", "price_pro_y", savings = "Save 17%"),
            ),
          limits = mapOf("maxSeats" to 999_999, "sso" to true),
        ),
        PricingBillingTier(
          key = "starter",
          name = "Starter",
          prices =
            listOf(
              BillingTierPrice(BillingInterval.Monthly, "$12", "price_st_m"),
              BillingTierPrice(BillingInterval.Annual, "$120", "price_st_y"),
            ),
        ),
      )

    var chosenTier: String? = null
    var chosenPriceId: String? = null
    var updatedCardClicked = 0
    screen {
      MoleculePricingTierPage(
        tiers = tiers,
        onSelectTier = { tier, price ->
          chosenTier = tier.key
          chosenPriceId = price.priceId
        },
        comparisonRows =
          listOf(
            PricingComparisonRow("SLA", mapOf("free" to "Community", "starter" to "99.5%", "pro" to "99.99%")),
          ),
      )
      MoleculePricingPlanUpdatedCard(planName = "Pro", onCta = { updatedCardClicked++ })
    }

    compose.onNodeWithText("Most popular").assertIsDisplayed()
    compose.onNodeWithText("Included").assertIsNotEnabled()
    compose.onNodeWithText("$30").assertIsDisplayed()
    compose.onNodeWithText("Continue").performScrollTo()
    compose.onNodeWithText("99.99%").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Annual").performScrollTo().performClick()
    compose.onNodeWithText("$300").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Save 17%").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Choose Pro").performScrollTo().performClick()
    assertEquals("pro", chosenTier)
    assertEquals("price_pro_y", chosenPriceId)

    compose.onNodeWithText("Continue").performScrollTo().performClick()
    assertEquals(1, updatedCardClicked)
  }

  // 4. home-page-{angular,react,solid,svelte,vue}
  @Test
  fun homePageGreetingHeroFeaturesTestimonialsAndCtas() {
    var primaryClicks = 0
    var secondaryClicks = 0
    var footerClicks = 0
    screen {
      MoleculeHomeGreeting()
      MoleculeHomeGreeting(userEmail = "sam@molecule.dev")
      MoleculeHomePage(
        heroTitle = "Ship cross-platform apps fast",
        heroSubtitle = "Unified Kotlin and TypeScript primitives",
        heroEyebrow = "Molecule v2",
        primaryCtaLabel = "Get started",
        onPrimaryCta = { primaryClicks++ },
        secondaryCtaLabel = "Read docs",
        onSecondaryCta = { secondaryClicks++ },
        features =
          listOf(
            HomeFeatureItem("f1", "Swappable bonds", "Swap providers without rewriting views", badge = "Core"),
            HomeFeatureItem("f2", "Multi-runtime", "JVM, Android, and WasmJS"),
          ),
        testimonials =
          listOf(
            HomeTestimonial("t1", "Cut our delivery time in half.", "Ada Lovelace", "CTO"),
          ),
        footerCtaTitle = "Ready to build?",
        footerCtaLabel = "Launch workspace",
        onFooterCta = { footerClicks++ },
        userName = "Luke",
      )
    }

    compose.onNodeWithText("Hello, World!").assertIsDisplayed()
    compose.onNodeWithText("Hello, sam@molecule.dev!").assertIsDisplayed()
    compose.onNodeWithText("Hello, Luke!").assertIsDisplayed()
    compose.onNodeWithText("Swappable bonds").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("\"Cut our delivery time in half.\"").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Get started").performScrollTo().performClick()
    compose.onNodeWithText("Read docs").performScrollTo().performClick()
    compose.onNodeWithText("Launch workspace").performScrollTo().performClick()
    assertEquals(1, primaryClicks)
    assertEquals(1, secondaryClicks)
    assertEquals(1, footerClicks)
  }

  // 5. legal-pages-{angular,react,solid,svelte,vue}
  @Test
  fun legalPageVersionsTableOfContentsPrintAndAcceptFlow() {
    val versions =
      listOf(
        LegalPageVersion(
          version = "2.0",
          effectiveDate = "2026-10-01",
          sections =
            listOf(
              LegalPageSectionSpec("intro", "Introduction", "Welcome to Molecule services."),
              LegalPageSectionSpec("data", "Data Usage", "We minimize collected telemetry."),
            ),
        ),
        LegalPageVersion(
          version = "1.0",
          effectiveDate = "2025-01-01",
          sections =
            listOf(
              LegalPageSectionSpec("legacy", "Legacy Terms", "Historical agreement terms."),
            ),
        ),
      )

    var printed = 0
    var acceptedVersion: String? = null
    var accepted by mutableStateOf(false)
    screen {
      MoleculeLegalPage(
        kind = LegalPageKind.Privacy,
        title = "Privacy Notice",
        versions = versions,
        appName = "Molecule",
        onPrint = { printed++ },
        onAccept = { ver ->
          acceptedVersion = ver.version
          accepted = true
        },
        accepted = accepted,
      )
    }

    compose.onNodeWithText("Privacy Policy").assertIsDisplayed()
    compose.onNodeWithText("2. Data Usage").performClick()
    compose.onNodeWithText("We minimize collected telemetry.").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Print").performScrollTo().performClick()
    assertEquals(1, printed)
    compose.onNodeWithText("Accept").performScrollTo().performClick()
    assertEquals("2.0", acceptedVersion)
    compose.onNodeWithText("Accepted").assertIsNotEnabled()

    compose.onNodeWithText("Version 2.0").performScrollTo().performClick()
    compose.onNodeWithText("v1.0 (2025-01-01)").performClick()
    compose.onNodeWithText("Historical agreement terms.").performScrollTo().assertIsDisplayed()
  }

  // 6. card-grid-{angular,react,solid,svelte,vue}
  @Test
  fun cardGridResponsiveLoadingEmptySelectionClickAndBentoGrid() {
    var loading by mutableStateOf(true)
    var items by mutableStateOf(emptyList<String>())
    var selected by mutableStateOf(setOf("Alpha"))
    var clickedItem: String? = null

    screen {
      MoleculeResponsiveCardGrid(
        items = items,
        key = { it },
        columns = 2,
        gap = CardGridGap.Sm,
        loading = loading,
        skeletonCount = 2,
        selectedIds = selected,
        onItemClick = { clickedItem = it },
        onToggleSelect = { id -> selected = if (id in selected) selected - id else selected + id },
        emptyState = { Text("Grid has zero cards") },
      ) { item, isSelected ->
        Text(if (isSelected) "$item (selected)" else item)
      }
      MoleculeResponsiveBentoGrid(
        items =
          listOf(
            BentoGridItem("b1", colSpan = 8, rowSpan = 1) { Text("Hero Bento") },
            BentoGridItem("b2", colSpan = 4, rowSpan = 1) { Text("Side Bento") },
          ),
      )
    }

    compose.onNodeWithContentDescription("Loading item 1").assertIsDisplayed()
    compose.onNodeWithText("Hero Bento").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Side Bento").performScrollTo().assertIsDisplayed()

    loading = false
    compose.onNodeWithText("Grid has zero cards").assertIsDisplayed()

    items = listOf("Alpha", "Beta")
    compose.onNodeWithText("Alpha (selected)").assertIsDisplayed()
    compose.onNodeWithText("Beta").performClick()
    assertEquals("Beta", clickedItem)
    compose.onNodeWithContentDescription("Select Beta").performClick()
    assertTrue("Beta" in selected)
  }

  // 7. client-search-{angular,react,solid,svelte,vue}
  @Test
  fun clientSearchBoxDebounceFuzzyHighlightNavigationAndHashQuery() {
    val nav = ListNavigationState(initialCount = 3, loop = true)
    assertEquals(0, nav.moveDown())
    assertEquals(2, nav.moveEnd())
    assertEquals(0, nav.moveDown())
    assertEquals(2, nav.moveUp())
    nav.updateCount(1)
    assertEquals(0, nav.activeIndex)

    assertEquals("tag:kotlin", parseHashSearchQuery("#kotlin", legacyField = "tag"))
    assertEquals("hello world", parseHashSearchQuery(formatHashSearchQuery("hello world")))

    data class Doc(
      val id: String,
      val title: String,
      val category: String,
    )

    val docs =
      listOf(
        Doc("1", "Kotlin Multiplatform Guide", "mobile"),
        Doc("2", "Compose Styling Basics", "ui"),
      )
    val index =
      LocalSearch.createIndex(
        docs,
        SearchOptions(
          id = { it.id },
          fields = setOf("title", "category"),
          values = { doc, field -> if (field == "title") listOf(doc.title) else listOf(doc.category) },
        ),
      )

    var chosenId: String? = null
    screen {
      MoleculeClientSearchBox(
        index = index,
        itemTitle = { it.title },
        itemSubtitle = { it.category },
        onSelect = { chosenId = it.id },
        debounceMs = 0L,
        placeholder = "Find docs",
      )
    }

    compose.onNodeWithContentDescription("Find docs").performTextReplacement("Kotln")
    compose.onNodeWithText("Kotlin Multiplatform Guide").assertIsDisplayed()
    compose.onNodeWithText("Compose Styling Basics").assertDoesNotExist()

    compose.onNodeWithContentDescription("Find docs").performKeyInput {
      pressKey(ComposeKey.DirectionDown)
      pressKey(ComposeKey.Enter)
    }
    assertEquals("1", chosenId)

    compose.onNodeWithContentDescription("Find docs").performTextReplacement("category:ui")
    compose.onNodeWithText("category:ui ×").assertIsDisplayed()
    compose.onNodeWithText("Compose Styling Basics").assertIsDisplayed()
    compose.onNodeWithText("Clear").performClick()
    compose.onNodeWithText("Kotlin Multiplatform Guide").assertIsDisplayed()
  }

  // 8. color-picker-{angular,react,solid,svelte,vue}
  @Test
  fun colorPickerConversionsHexValidationSwatchesAlphaAndEyedropper() {
    assertTrue(isValidHexColor("#abc"))
    assertTrue(isValidHexColor("112233"))
    assertTrue(isValidHexColor("#11223380"))
    assertFalse(isValidHexColor("#zzzzzz"))

    val rgb = hexToRgb("#3b82f6")
    assertEquals(RgbColor(59, 130, 246, 1f), rgb)
    assertEquals("#3b82f6", rgbToHex(rgb))
    val hsvRoundTrip = hsvToRgb(rgbToHsv(rgb))
    assertEquals(rgb.r, hsvRoundTrip.r)
    assertEquals(rgb.g, hsvRoundTrip.g)
    assertEquals(rgb.b, hsvRoundTrip.b)
    val hslRoundTrip = hslToRgb(rgbToHsl(rgb))
    assertTrue(kotlin.math.abs(rgb.r - hslRoundTrip.r) <= 1)
    assertTrue(kotlin.math.abs(rgb.g - hslRoundTrip.g) <= 1)
    assertTrue(kotlin.math.abs(rgb.b - hslRoundTrip.b) <= 1)
    assertEquals("rgb(59, 130, 246)", formatColorString(rgb, ColorFormat.Rgb))
    assertTrue(formatColorString(rgb.copy(a = 0.5f), ColorFormat.Hex, includeAlpha = true).endsWith("80"))

    var color by mutableStateOf("#ef4444")
    screen {
      MoleculeColorPicker(
        value = color,
        onChange = { color = it },
        swatches = listOf("#ef4444", "#22c55e"),
        showAlpha = true,
        onEyedropper = { "#06b6d4" },
      )
    }

    compose.onNodeWithText("RGB").performClick()
    compose.onNodeWithText("rgba(239, 68, 68, 100%)").assertIsDisplayed()
    compose.onNodeWithText("HSL").performClick()
    compose.onNodeWithContentDescription("Swatch #22c55e").performScrollTo().performClick()
    assertEquals("#22c55eff", color)

    compose.onNodeWithText("Hex code").performScrollTo().performTextReplacement("#bad")
    compose.onNodeWithText("Hex code").performTextReplacement("#xyz")
    compose.onNodeWithText("Revert").performClick()
    compose.onNodeWithText("Eyedropper").performScrollTo().performClick()
    assertEquals("#06b6d4ff", color)
  }

  // 9. keyboard-shortcuts-{angular,react,solid,svelte,vue}
  @Test
  fun keyboardShortcutsExpandFormatRegistrationAndHelpModalRebind() {
    assertEquals(
      listOf("ctrl+k", "command+k", "escape"),
      expandShortcutKeys(listOf(" Mod+K ", "Escape", "")),
    )
    assertEquals(
      "Ctrl+Shift+K",
      formatShortcutChord(ShortcutChord(ComposeKey.K, ctrl = true, shift = true)),
    )

    val provider = ComposeShortcuts()
    var triggered = 0
    var modalOpen by mutableStateOf(true)
    var rebound: Pair<String, String>? = null

    screen {
      RememberMoleculeShortcut(
        provider = provider,
        keys = ShortcutChord(ComposeKey.K, ctrl = true),
        description = "Open search",
      ) {
        triggered++
      }
      Box(
        Modifier
          .size(20.dp)
          .moleculeShortcuts(provider)
          .testTag("shortcut-host")
          .focusable(),
      )
      MoleculeShortcutsHelpModal(
        open = modalOpen,
        shortcuts =
          listOf(
            ShortcutBindingEntry("s1", "Navigation", "Ctrl+K", "Quick search", customizable = true),
            ShortcutBindingEntry("s2", "Editing", "Ctrl+S", "Save document", customizable = false),
          ),
        onDismiss = { modalOpen = false },
        onRebind = { id, keys -> rebound = id to keys },
      )
    }

    compose.onNodeWithText("Quick search").assertIsDisplayed()
    compose.onNodeWithContentDescription("Filter shortcuts…").performTextReplacement("save")
    compose.onNodeWithText("Save document").assertIsDisplayed()
    compose.onNodeWithText("Quick search").assertDoesNotExist()

    compose.onNodeWithContentDescription("Filter shortcuts…").performTextReplacement("")
    compose.onNodeWithText("Rebind").performClick()
    compose.onNodeWithContentDescription("Press keys or type chord").performTextReplacement("Alt+P")
    compose.onNodeWithText("Save").performClick()
    assertEquals("s1" to "Alt+P", rebound)

    compose.onNodeWithText("Close").performClick()
    assertFalse(modalOpen)

    val host = compose.onNodeWithTag("shortcut-host")
    host.performSemanticsAction(SemanticsActions.RequestFocus)
    host.performKeyInput {
      keyDown(ComposeKey.CtrlLeft)
      pressKey(ComposeKey.K)
      keyUp(ComposeKey.CtrlLeft)
    }
    compose.waitForIdle()
    assertEquals(1, triggered)
  }

  // 10. moderation-queue-{angular,react,solid,svelte,vue}
  @Test
  fun moderationQueueTabsSeverityReasonAndBulkActions() {
    assertEquals(Tone.Info, moderationSeverityTone(null))
    assertEquals(Tone.Warning, moderationSeverityTone(ModerationSeverity.Medium))
    assertEquals(Tone.Error, moderationSeverityTone(ModerationSeverity.High))

    val items =
      listOf(
        ModerationItem("m1", ModerationItemKind.Post, "Spam link post", "Spam", "alice", "2m ago", ModerationSeverity.High),
        ModerationItem("m2", ModerationItemKind.Comment, "Borderline reply", "Tone", "bob", "5m ago", ModerationSeverity.Medium),
        ModerationItem(
          id = "m3",
          kind = ModerationItemKind.Profile,
          preview = "Verified bio",
          reason = "Review",
          reportedAt = "1h ago",
          status = ModerationStatus.Approved,
        ),
      )

    var approved: Pair<String, String?>? = null
    var rejected: Pair<String, String?>? = null
    var escalated: Pair<String, String?>? = null
    var bulkCall: Triple<ModerationBulkAction, List<String>, String?>? = null

    screen {
      MoleculeModerationQueue(
        items = items,
        onApprove = { id, reason -> approved = id to reason },
        onReject = { id, reason -> rejected = id to reason },
        onEscalate = { id, reason -> escalated = id to reason },
        onBulkAction = { action, ids, reason -> bulkCall = Triple(action, ids, reason) },
      )
    }

    compose.onNodeWithText("Pending (2)").assertIsDisplayed()
    compose.onNodeWithText("Decision reason (optional)").performTextReplacement("Policy 4.2")
    compose.onAllNodesWithText("Approve")[0].performScrollTo().performClick()
    assertEquals("m1" to "Policy 4.2", approved)
    compose.onAllNodesWithText("Reject")[0].performScrollTo().performClick()
    assertEquals("m1" to "Policy 4.2", rejected)
    compose.onAllNodesWithText("Escalate")[0].performScrollTo().performClick()
    assertEquals("m1" to "Policy 4.2", escalated)

    compose.onNodeWithContentDescription("Select all items").performScrollTo().performClick()
    compose.onNodeWithText("2 selected").assertIsDisplayed()
    compose.onNodeWithText("Bulk reject").performClick()
    assertEquals(Triple(ModerationBulkAction.Reject, listOf("m1", "m2"), "Policy 4.2"), bulkCall)

    compose.onNodeWithText("Approved (1)").performScrollTo().performClick()
    compose.onNodeWithText("Verified bio").assertIsDisplayed()
  }

  // 11. chatbot-tester-{angular,react,solid,svelte,vue}
  @Test
  fun chatbotTesterAssertionsScenariosMetricsPromptSendAndReset() {
    val scenario =
      ChatbotScenario(
        id = "sc-refund",
        name = "Refund policy",
        prompt = "How do refunds work?",
        assertions =
          listOf(
            ChatbotAssertion("a1", "Mentions 30 days", ChatbotAssertionKind.Contains, "30 days"),
            ChatbotAssertion("a2", "No profanity", ChatbotAssertionKind.NotContains, "curse"),
            ChatbotAssertion("a3", "Fast response", ChatbotAssertionKind.MaxLatencyMs, "500"),
            ChatbotAssertion("a4", "Has URL", ChatbotAssertionKind.RegexMatch, "https://\\S+"),
          ),
      )
    val passResult = evaluateChatbotScenario(scenario, "Refunds within 30 days at https://mol.dev/help", 180L, 40, 25)
    assertTrue(passResult.passed)
    assertEquals(65, passResult.totalTokens)
    val failResult = evaluateChatbotScenario(scenario, "No refunds", 900L, 10, 5)
    assertFalse(failResult.passed)

    var messages by mutableStateOf(
      listOf(
        ChatbotTesterMessage("1", ChatbotMessageRole.User, "Hello"),
        ChatbotTesterMessage("2", ChatbotMessageRole.Assistant, "Hi there!", latencyMs = 120L, promptTokens = 12, completionTokens = 8),
      ),
    )
    var sentPrompt: Pair<String, String>? = null
    var ranScenarioId: String? = null
    var activeBot by mutableStateOf("bot-a")
    var resetCount = 0

    screen {
      MoleculeChatbotTester(
        messages = messages,
        onSend = { prompt, sys -> sentPrompt = prompt to sys },
        systemPrompt = "Be concise",
        bots = listOf(ChatbotOption("bot-a", "Support Bot"), ChatbotOption("bot-b", "Sales Bot")),
        selectedBotId = activeBot,
        onBotChange = { activeBot = it },
        scenarios = listOf(scenario),
        onRunScenario = { ranScenarioId = it.id },
        scenarioResults = mapOf(scenario.id to passResult),
        onResetTranscript = {
          resetCount++
          messages = emptyList()
        },
      )
    }

    compose.onNodeWithText("PASS").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Run").performScrollTo().performClick()
    assertEquals("sc-refund", ranScenarioId)

    compose.onNodeWithText("Support Bot").performScrollTo().performClick()
    compose.onNodeWithText("Sales Bot").performClick()
    assertEquals("bot-b", activeBot)

    compose.onNodeWithContentDescription("Type a test prompt…").performScrollTo().performTextInput("Test pricing")
    compose.onNodeWithText("Send").performScrollTo().performClick()
    assertEquals("Test pricing" to "Be concise", sentPrompt)

    compose.onNodeWithText("Reset transcript").performScrollTo().performClick()
    assertEquals(1, resetCount)
    assertTrue(messages.isEmpty())
  }

  // 12. embeddable-chat-widget & framework wrappers
  @Test
  fun embeddableChatWidgetSseParsingSnippetUnreadBadgeAndDrawer() {
    val chunk =
      listOf(
        """data: {"type":"content","delta":"Hello "}""",
        """data: {"text":"world"}""",
        "plain line",
        """data: {"type":"error","message":"rate limit"}""",
        "data: [DONE]",
      ).joinToString("\n")
    val parsed = parseEmbeddableChatSseChunk(chunk)
    assertEquals(
      listOf(
        EmbeddableChatStreamEvent.Content("Hello "),
        EmbeddableChatStreamEvent.Content("world"),
        EmbeddableChatStreamEvent.Content("plain line\n"),
        EmbeddableChatStreamEvent.Error("rate limit"),
        EmbeddableChatStreamEvent.Done,
      ),
      parsed,
    )

    val config =
      EmbeddableChatWidgetConfig(
        apiBaseUrl = "https://api.molecule.dev",
        brandName = "Acme \"Support\"",
        position = EmbeddableChatWidgetPosition.BottomLeft,
        theme = EmbeddableChatWidgetTheme(primaryHex = "#10b981", primaryForegroundHex = "#ffffff"),
        greeting = "Welcome! How can we help?",
      )
    val snippet = generateEmbeddableChatSnippet(config)
    assertTrue(snippet.contains("""src="https://api.molecule.dev/widget.js""""))
    assertTrue(snippet.contains("""data-brand-name="Acme &quot;Support&quot;""""))
    assertTrue(snippet.contains("""data-position="bottom-left""""))

    var clock = 1_000L
    val controller = EmbeddableChatWidgetController(config, defaultOpen = false, nowMs = { clock++ })
    controller.receiveAssistantMessage("New promotion available!")
    assertEquals(1, controller.unreadCount)
    assertNull(controller.error)

    screen {
      MoleculeEmbeddableChatWidget(
        controller = controller,
        onSend = { text ->
          controller.sendMessage(
            text,
            listOf(
              EmbeddableChatStreamEvent.Content("Reply to: "),
              EmbeddableChatStreamEvent.Content(text),
              EmbeddableChatStreamEvent.Done,
            ),
          )
        },
        showSnippetButton = true,
      )
    }

    compose.onNodeWithText("1").assertIsDisplayed()
    compose.onNodeWithContentDescription("Open Acme \"Support\" chat").performClick()
    assertTrue(controller.isOpen)
    assertEquals(0, controller.unreadCount)

    compose.onNodeWithText("Welcome! How can we help?").assertIsDisplayed()
    compose.onNodeWithText("Embed").performClick()
    compose.onNodeWithText(snippet).assertIsDisplayed()

    compose.onNodeWithContentDescription("Write a message…").performScrollTo().performTextInput("Order status?")
    compose.onNodeWithText("Send").performScrollTo().performClick()
    compose.onNodeWithText("Reply to: Order status?").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Minimize").performScrollTo().performClick()
    assertFalse(controller.isOpen)
  }
}
