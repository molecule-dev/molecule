package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import dev.molecule.resources.Res
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class Wave5GroupAPart2Test {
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

  // 13. query-{angular,react,solid,svelte,vue}
  @Test
  fun queryBindingAndBoundaryLoadingDataKeepPreviousErrorAndRefetch() {
    var failFirst by mutableStateOf(true)
    var pageNum by mutableStateOf(1)
    val page2Gate = CompletableDeferred<String>()
    var observedPrevious = false

    screen {
      val scope = rememberCoroutineScope()
      val client = remember(scope) { MemoryQueryClient(scope) }
      val options =
        remember(pageNum) {
          QueryOptions(
            key = QueryKey("items", pageNum.toString()),
            principal = "user-1",
            keepPreviousData = true,
          ) {
            if (pageNum == 1) {
              if (failFirst) throw IllegalStateException("Network down")
              "Page 1 loaded"
            } else {
              page2Gate.await()
            }
          }
        }
      val binding = rememberMoleculeQuery(client, options)
      if (binding.isPreviousData) observedPrevious = true

      MoleculeQueryBoundary(
        binding = binding,
        loading = { Text("Loading query…") },
        content = { value -> Text(value) },
      )

      val missingBinding =
        MoleculeQueryBinding<String>(
          state = QueryState(status = QueryStatus.Error, error = RequestFailure(404)),
          isPreviousData = false,
          isStale = true,
          setData = {},
          refetch = {},
        )
      MoleculeQueryBoundary(
        binding = missingBinding,
        missing = { Text("Record not found") },
        content = { value -> Text(value) },
      )
    }

    compose.waitUntil(timeoutMillis = 2000) {
      compose.onAllNodesWithText("Network down").fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("Network down").assertIsDisplayed()
    compose.onNodeWithText("Record not found").assertIsDisplayed()

    failFirst = false
    compose.onNodeWithText("Retry").performClick()
    compose.waitUntil(timeoutMillis = 2000) {
      compose.onAllNodesWithText("Page 1 loaded").fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("Page 1 loaded").assertIsDisplayed()

    pageNum = 2
    compose.waitForIdle()
    assertTrue(observedPrevious)
    compose.onNodeWithText("Page 1 loaded").assertIsDisplayed()

    page2Gate.complete("Page 2 loaded")
    compose.waitUntil(timeoutMillis = 2000) {
      compose.onAllNodesWithText("Page 2 loaded").fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("Page 2 loaded").assertIsDisplayed()
  }

  // 14. root-error-boundary-{angular,react,solid,svelte,vue}
  @Test
  fun rootErrorBoundaryCaptureDetailsRetryReloadAndReport() {
    val guardState = RootErrorBoundaryState()
    val guarded = guardState.guard("GuardHost") { throw IllegalArgumentException("Guarded failure") }
    assertNull(guarded)
    assertEquals("Guarded failure", guardState.error?.message)
    assertEquals("GuardHost", guardState.error?.componentStack)
    guardState.reset()
    assertNull(guardState.error)

    val state = RootErrorBoundaryState()
    var logged: RootErrorReport? = null
    var reported: RootErrorReport? = null
    var retried = 0
    var reloaded = 0

    screen {
      MoleculeRootErrorBoundary(
        state = state,
        onError = { logged = it },
        onRetry = { retried++ },
        onReload = { reloaded++ },
        onReport = { reported = it },
      ) { capture ->
        Button(onClick = { capture(IllegalStateException("Boom crash")) }) {
          Text("Trigger error")
        }
      }
    }

    compose.onNodeWithText("Trigger error").performClick()
    assertNotNull(logged)
    compose.onNodeWithText("An unexpected error occurred.").assertIsDisplayed()
    compose.onNodeWithText("Boom crash").assertIsDisplayed()

    compose.onNodeWithText("Show details").performClick()
    compose.onNodeWithText("Hide details").assertIsDisplayed()

    compose.onNodeWithText("Report issue").performClick()
    assertEquals("Boom crash", reported?.message)

    compose.onNodeWithText("Reload").performClick()
    assertEquals(1, reloaded)

    compose.onNodeWithText("Retry").performClick()
    assertEquals(1, retried)
    compose.onNodeWithText("Trigger error").assertIsDisplayed()
  }

  // 15. rule-builder-{angular,react,solid,svelte,vue}
  @Test
  fun ruleBuilderEvaluationJsonRoundTripAndUiMutations() {
    assertEquals(8, defaultRuleOperators(RuleFieldType.Text).size)
    assertEquals(7, defaultRuleOperators(RuleFieldType.Number).size)
    assertEquals(4, defaultRuleOperators(RuleFieldType.Date).size)
    assertEquals(2, defaultRuleOperators(RuleFieldType.Boolean).size)

    val complexRule =
      RuleGroupNode(
        id = "root",
        op = RuleGroupOp.AND,
        children =
          listOf(
            RuleCondition("c1", "name", RuleOp.STARTS_WITH, "mol"),
            RuleCondition("c2", "score", RuleOp.BETWEEN, "50", "100"),
            RuleCondition("c3", "active", RuleOp.IS_TRUE),
            RuleGroupNode(
              id = "g1",
              op = RuleGroupOp.OR,
              children =
                listOf(
                  RuleCondition("c4", "role", RuleOp.IN, "admin, owner"),
                  RuleCondition("c5", "notes", RuleOp.IS_EMPTY),
                ),
            ),
          ),
      )

    assertTrue(
      evaluateRuleGroup(
        complexRule,
        mapOf("name" to "Molecule", "score" to 75, "active" to true, "role" to "owner", "notes" to "ok"),
      ),
    )
    assertFalse(
      evaluateRuleGroup(
        complexRule,
        mapOf("name" to "Molecule", "score" to 120, "active" to true, "role" to "owner", "notes" to "ok"),
      ),
    )
    assertTrue(
      evaluateRuleGroup(
        RuleCondition("d1", "created", RuleOp.AFTER, "2026-01-01"),
        mapOf("created" to "2026-06-15"),
      ),
    )
    assertTrue(
      evaluateRuleGroup(
        RuleCondition("n1", "tag", RuleOp.NOT_IN, "spam, bot"),
        mapOf("tag" to "verified"),
      ),
    )

    val json = exportRuleGroupJson(complexRule)
    assertEquals(complexRule, importRuleGroupJson(json))
    // Root cannot be removed by removeRuleNode.
    assertEquals("root", removeRuleNode(complexRule, "root").id)

    val schema =
      RuleSchemaSpec(
        fields =
          listOf(
            RuleFieldSpec("status", "Status", RuleFieldType.Select, options = listOf("open", "closed")),
            RuleFieldSpec("amount", "Amount", RuleFieldType.Number),
          ),
      )
    var root by mutableStateOf(
      RuleGroupNode(
        id = "root",
        op = RuleGroupOp.AND,
        children = listOf(RuleCondition("c1", "status", RuleOp.EQUALS, "open")),
      ),
    )
    var exported: String? = null

    screen {
      MoleculeRuleBuilder(
        schema = schema,
        root = root,
        onChange = { root = it },
        onExportJson = { exported = it },
      )
    }

    compose.onNodeWithText("Match all conditions").assertIsDisplayed()
    compose.onNodeWithText("AND").performClick()
    assertEquals(RuleGroupOp.OR, root.op)
    compose.onNodeWithText("Match any condition").assertIsDisplayed()

    compose.onAllNodesWithText("+ Add condition")[0].performScrollTo().performClick()
    assertEquals(2, root.children.size)

    compose.onAllNodesWithText("+ Add group")[0].performScrollTo().performClick()
    assertEquals(3, root.children.size)
    compose.onNodeWithText("Remove group").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Export JSON").performScrollTo().performClick()
    assertNotNull(exported)
    assertEquals(root, importRuleGroupJson(exported!!))
  }

  // 16. search-ui-{angular,react,solid,svelte,vue}
  @Test
  fun searchUiFacetsActiveFiltersSortHighlightAndPagination() {
    var query by mutableStateOf("")
    var toggledFacet: Pair<String, String>? = null
    var removedFilter: SearchFilter? = null
    var selectedSort by mutableStateOf("relevance")
    var clickedHitId: String? = null
    var page by mutableStateOf(1)

    val hits =
      listOf(
        SearchUiHit(
          id = "h1",
          title = "Compose Search Guide",
          description = "Fast local search",
          meta = "Docs",
          related = false,
          matchedTerms = listOf("search"),
          payload = "h1",
        ),
        SearchUiHit("h2", "Indexing Tips", "Related ranking notes", related = true, payload = "h2"),
      )

    screen {
      MoleculeSearchUi(
        query = query,
        onQueryChange = { query = it },
        hits = hits,
        onHitClick = { clickedHitId = it.id },
        facets =
          listOf(
            SearchFacetGroup(
              field = "category",
              label = "Category",
              options = listOf(SearchFacetOption("guides", "Guides", count = 4)),
            ),
          ),
        activeFilters = listOf(SearchFilter("tag", listOf("legacy"), negate = true)),
        onToggleFacet = { field, value -> toggledFacet = field to value },
        onRemoveFilter = { removedFilter = it },
        sortOptions = listOf(SearchSortOption("relevance", "Relevance"), SearchSortOption("newest", "Newest")),
        selectedSortId = selectedSort,
        onSortChange = { selectedSort = it },
        page = page,
        totalPages = 3,
        totalCount = 24,
        onPageChange = { page = it },
        placeholder = "Search articles",
      )
    }

    compose.onNodeWithText("/").assertIsDisplayed()
    compose.onNodeWithText("24 results").assertIsDisplayed()
    compose.onNodeWithText("related").assertIsDisplayed()

    compose.onNodeWithContentDescription("Search articles").performTextReplacement("search")
    assertEquals("search", query)
    compose.onNodeWithText("Clear search").assertIsDisplayed()

    compose.onNodeWithText("Guides (4)").performClick()
    assertEquals("category" to "guides", toggledFacet)

    compose.onNodeWithText("−tag:legacy ×").performClick()
    assertTrue(removedFilter?.negate == true)

    compose.onNodeWithText("Sort: Relevance").performClick()
    compose.onNodeWithText("Newest").performClick()
    assertEquals("newest", selectedSort)

    compose.onNodeWithText("Compose Search Guide").performScrollTo().performClick()
    assertEquals("h1", clickedHitId)

    compose.onNodeWithText("Page 1 of 3").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Next").performScrollTo().performClick()
    assertEquals(2, page)
  }

  // 17. settings-panel-{angular,react,solid,svelte,vue}
  @Test
  fun settingsPanelSectionsDirtyTrackingFieldsSaveAndReset() {
    val unitState = SettingsPanelState(mapOf("theme" to "light", "alerts" to "true"))
    assertFalse(unitState.isDirty)
    unitState.set("theme", "dark")
    assertTrue(unitState.isDirty)
    assertEquals(setOf("theme"), unitState.dirtyKeys)
    unitState.reset()
    assertFalse(unitState.isDirty)
    unitState.set("alerts", "false")
    unitState.markSaved()
    assertFalse(unitState.isDirty)
    assertEquals("false", unitState.saved["alerts"])

    val sections =
      listOf(
        SettingsPanelSection(
          id = "general",
          title = "General",
          description = "Workspace defaults",
          fields =
            listOf(
              SettingsFieldSpec("displayName", "Display name", SettingsFieldKind.Text(placeholder = "Your name")),
              SettingsFieldSpec("darkMode", "Dark mode", SettingsFieldKind.Toggle),
              SettingsFieldSpec("region", "Region", SettingsFieldKind.Select(listOf("US", "EU"))),
            ),
        ),
        SettingsPanelSection(
          id = "security",
          title = "Security",
          fields =
            listOf(
              SettingsFieldSpec("apiKey", "API Key", SettingsFieldKind.Secret()),
            ),
        ),
      )

    var savedMap: Map<String, String>? = null
    var resetCalls = 0
    screen {
      MoleculeSettingsPanel(
        sections = sections,
        initialValues = mapOf("displayName" to "Luke", "darkMode" to "false", "region" to "US", "apiKey" to "sk-initial"),
        onSave = { savedMap = it },
        onReset = { resetCalls++ },
      )
    }

    compose.onNodeWithText("Save changes").performScrollTo().assertIsNotEnabled()
    compose.onNodeWithText("Reset").performScrollTo().assertIsNotEnabled()

    compose.onNodeWithText("Display name").performScrollTo().performTextReplacement("Luke H.")
    compose.onNodeWithText("1 unsaved").performScrollTo().assertIsDisplayed()
    compose.onNodeWithContentDescription("Dark mode").performScrollTo().performClick()
    compose.onNodeWithText("2 unsaved").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Security").performScrollTo().performClick()
    compose.onNodeWithText("Show").performScrollTo().performClick()
    compose.onNodeWithText("Hide").assertIsDisplayed()

    compose.onNodeWithText("Reset").performScrollTo().performClick()
    assertEquals(1, resetCalls)
    compose.onNodeWithText("Save changes").assertIsNotEnabled()

    compose.onNodeWithText("API Key").performScrollTo().performTextReplacement("sk-live-999")
    compose.onNodeWithText("Save changes").performScrollTo().performClick()
    assertEquals("sk-live-999", savedMap?.get("apiKey"))
  }

  // 18. spreadsheet-grid-{angular,react,solid,svelte,vue}
  @Test
  fun spreadsheetModelFormulasCyclesUndoRedoSortFilterCsvAndGridUi() {
    assertEquals("A", spreadsheetColumnLetter(0))
    assertEquals("Z", spreadsheetColumnLetter(25))
    assertEquals("AA", spreadsheetColumnLetter(26))
    assertEquals("ZZ", spreadsheetColumnLetter(701))
    assertEquals("AAA", spreadsheetColumnLetter(702))
    assertEquals(26, spreadsheetColumnIndex("AA"))
    assertEquals("B3", spreadsheetCellRef(2, 1))
    assertEquals(2 to 1, parseSpreadsheetCellRef("B3"))
    assertEquals(SpreadsheetSelection(1, 0, 3, 2), SpreadsheetSelection(3, 2, 1, 0).normalized())
    assertEquals(listOf(listOf("1", "2"), listOf("3", "4")), parseClipboardTsv("1\t2\r\n3\t4\r\n"))
    assertEquals(2..13, computeSpreadsheetVisibleRange(100, 200, 25, 100, overscan = 2))

    val model =
      SpreadsheetModel(
        rows = 4,
        columns = 4,
        initialCells =
          mapOf(
            "A1" to "10",
            "A2" to "20",
            "A3" to "30",
            "A4" to "note, \"q\"",
            "B1" to "=SUM(A1:A4)",
            "B2" to "=AVG(A1:A3)",
            "B3" to "=MIN(A1:A3)+MAX(A1:A3)",
            "B4" to "=COUNT(A1:A4)",
            "C1" to "=(A1+A2)*2-5",
            "C2" to "=10/0",
            "C3" to "=D3+1",
            "D3" to "=C3+1",
            "D1" to "=UNKNOWN(A1)",
          ),
      )

    assertEquals("60", model.evaluate("B1"))
    assertEquals("20", model.evaluate("B2"))
    assertEquals("40", model.evaluate("B3"))
    assertEquals("3", model.evaluate("B4"))
    assertEquals("55", model.evaluate("C1"))
    assertEquals("#DIV/0!", model.evaluate("C2"))
    assertEquals("#CYCLE!", model.evaluate("C3"))
    assertEquals("#CYCLE!", model.evaluate("D3"))
    assertEquals("#NAME?", model.evaluate("D1"))

    val csv = model.exportCsv(includeEvaluated = true)
    assertTrue(csv.contains("\"note, \"\"q\"\"\""))
    assertTrue(csv.contains("60"))

    model.setRowFilter(0, "20")
    assertEquals(listOf(1), model.visibleRowIndices())
    model.clearRowFilter()
    assertEquals(listOf(0, 1, 2, 3), model.visibleRowIndices())

    val sortModel = SpreadsheetModel(3, 2, mapOf("A1" to "30", "A2" to "10", "A3" to "20"))
    sortModel.sortByColumn(0, ascending = true)
    assertEquals(listOf("10", "20", "30"), (0..2).map { sortModel.evaluate(it, 0) })
    assertTrue(sortModel.undo())
    assertEquals("30", sortModel.evaluate(0, 0))
    assertTrue(sortModel.redo())
    assertEquals("10", sortModel.evaluate(0, 0))

    sortModel.pasteTsv(0, 1, "x\ny")
    assertEquals("x\ny", sortModel.copySelectionTsv(SpreadsheetSelection(0, 1, 1, 1)))
    assertEquals("10\tx\n20\ty", serializeSelectionTsv(sortModel.cells, SpreadsheetSelection(0, 0, 1, 1)))

    val uiModel = SpreadsheetModel(2, 2, mapOf("A1" to "7", "A2" to "8"))
    var exportedCsv: String? = null
    screen {
      MoleculeSpreadsheetGrid(model = uiModel, onExportCsv = { exportedCsv = it })
    }

    compose.onNodeWithContentDescription("Cell B1").performScrollTo().performClick()
    compose.onNodeWithText("Formula / value").performScrollTo().performTextReplacement("=A1+A2")
    compose.onNodeWithText("Apply").performScrollTo().performClick()
    assertEquals("15", uiModel.evaluate("B1"))
    compose.onNodeWithText("15").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Undo").performScrollTo().performClick()
    assertEquals("", uiModel.evaluate("B1"))
    compose.onNodeWithText("Redo").performScrollTo().performClick()
    assertEquals("15", uiModel.evaluate("B1"))

    compose.onNodeWithText("Export CSV").performScrollTo().performClick()
    assertTrue(exportedCsv?.contains("7,15") == true)
  }

  // 19. stepper-{angular,react,solid,svelte,vue}
  @Test
  fun stepperFeatureValidationSkipVariantsBackNextAndComplete() {
    assertEquals(0f, computeStepperProgress(0, 3))
    assertEquals(0.5f, computeStepperProgress(1, 3))
    assertEquals(1f, computeStepperProgress(2, 3))
    assertEquals(1f, computeStepperProgress(0, 1))
    assertEquals(
      StepperStepStatus.Error,
      resolveStepperStepStatus(0, 0, StepperFeatureStep("s1", "S1", error = "Bad")),
    )

    var accountValid by mutableStateOf(false)
    val visited = mutableListOf<Int>()
    var completedCalls = 0
    val steps =
      listOf(
        StepperFeatureStep(
          id = "account",
          label = "Account",
          validate = { if (!accountValid) "Email is required" else null },
          content = { Text("Account step body") },
        ),
        StepperFeatureStep(
          id = "profile",
          label = "Profile",
          optional = true,
          content = { Text("Optional profile body") },
        ),
        StepperFeatureStep(
          id = "confirm",
          label = "Confirm",
          content = { Text("Final review body") },
        ),
      )

    screen {
      MoleculeStepperFeature(
        steps = steps,
        linear = true,
        orientation = Orientation.Horizontal,
        variant = StepperVisualVariant.Dots,
        onStepChange = { visited.add(it) },
        onComplete = { completedCalls++ },
      )
    }

    compose.onNodeWithText("Account step body").assertIsDisplayed()
    compose.onNodeWithText("Back").assertIsNotEnabled()

    compose.onNodeWithText("Next").performClick()
    compose.onNodeWithText("Email is required").assertIsDisplayed()
    compose.onNodeWithText("Account step body").assertIsDisplayed()

    accountValid = true
    compose.onNodeWithText("Next").performClick()
    compose.onNodeWithText("Optional profile body").assertIsDisplayed()

    compose.onNodeWithText("Skip").performClick()
    compose.onNodeWithText("Final review body").assertIsDisplayed()

    compose.onNodeWithText("Back").performClick()
    compose.onNodeWithText("Optional profile body").assertIsDisplayed()

    compose.onNodeWithText("Next").performClick()
    compose.onNodeWithText("Complete").performClick()
    assertEquals(1, completedCalls)
    compose.onNodeWithText("All steps completed").assertIsDisplayed()
    assertTrue(visited.containsAll(listOf(1, 2)))
  }

  // 20. storefront-chrome-{angular,react,solid,svelte,vue}
  @Test
  fun storefrontChromeAnnouncementNavCategoriesCartBadgePromoAndFooter() {
    val navigated = mutableListOf<String>()
    var selectedCategory: String? = null
    var searchClicks = 0
    var cartClicks = 0
    var signedOut = 0

    screen {
      MoleculeStorefrontChrome(
        brand = "Acme Store",
        onNavigate = { navigated.add(it) },
        announcementMessage = "Free shipping over $50",
        announcementCtaLabel = "Shop sale",
        announcementCtaTo = "/sale",
        navLinks =
          listOf(
            StorefrontNavLink("/new", "New Arrivals", active = true),
            StorefrontNavLink("/deals", "Deals"),
          ),
        categories =
          listOf(
            StorefrontCategory("audio", "Audio", active = true),
            StorefrontCategory("wearables", "Wearables"),
          ),
        onCategorySelect = { selectedCategory = it.id },
        onSearchClick = { searchClicks++ },
        cartItemCount = 3,
        onCartClick = { cartClicks++ },
        promoBanner = StorefrontPromoBanner("Winter Drop", "Limited run", "Explore", "/winter"),
        footerColumns =
          listOf(
            StorefrontFooterColumn("Support", listOf(StorefrontNavLink("/help", "Help Center"))),
          ),
        footerTagline = "Built to last",
        copyright = "© 2026 Acme Inc.",
        isAuthenticated = true,
        profileInitials = "LH",
        onAccountClick = { navigated.add("/account") },
        onSignOut = { signedOut++ },
      ) {
        Text("Featured catalog content")
      }
    }

    compose.onNodeWithText("Free shipping over $50").assertIsDisplayed()
    compose.onNodeWithText("3").assertIsDisplayed()
    compose.onNodeWithText("Featured catalog content").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("© 2026 Acme Inc.").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Shop sale").performScrollTo().performClick()
    compose.onNodeWithText("Wearables").performScrollTo().performClick()
    compose.onNodeWithText("Search").performScrollTo().performClick()
    compose.onNodeWithText("Cart").performScrollTo().performClick()
    compose.onNodeWithText("Explore").performScrollTo().performClick()
    compose.onNodeWithText("Help Center").performScrollTo().performClick()

    compose.onNodeWithText("LH").performScrollTo().performClick()
    compose.onNodeWithText("Sign out").performClick()

    assertTrue("/sale" in navigated)
    assertTrue("/winter" in navigated)
    assertTrue("/help" in navigated)
    assertEquals("wearables", selectedCategory)
    assertEquals(1, searchClicks)
    assertEquals(1, cartClicks)
    assertEquals(1, signedOut)
  }

  // 21. timeline-{angular,react,solid,svelte,vue}
  @Test
  fun timelineFeatureGroupingStatusMarkersFilterChipsAndExpandableDetails() {
    val entries =
      listOf(
        TimelineFeatureEntry(
          id = "t1",
          dateGroup = "Today",
          timestamp = "10:15 AM",
          title = "Production deploy",
          summary = "Released v2.4.0",
          details = "Build #42 SHA abc123",
          category = "Deploy",
          status = TimelineEntryStatus.Completed,
        ),
        TimelineFeatureEntry(
          id = "t2",
          dateGroup = "Today",
          timestamp = "09:40 AM",
          title = "Elevated latency",
          summary = "EU edge spike",
          category = "Alert",
          status = TimelineEntryStatus.Error,
        ),
        TimelineFeatureEntry(
          id = "t3",
          dateGroup = "Yesterday",
          timestamp = "04:00 PM",
          title = "Canary rollout",
          category = "Deploy",
          status = TimelineEntryStatus.Active,
        ),
      )

    val groupedAll = groupTimelineEntries(entries)
    assertEquals(listOf("Today", "Yesterday"), groupedAll.keys.toList())
    assertEquals(1, groupTimelineEntries(entries, activeCategory = "Alert")["Today"]?.size)
    assertEquals(1, groupTimelineEntries(entries, activeStatus = TimelineEntryStatus.Active)["Yesterday"]?.size)

    var clickedEntryId: String? = null
    screen {
      MoleculeTimelineFeature(
        entries = entries,
        onEntryClick = { clickedEntryId = it.id },
      )
    }

    compose.onNodeWithText("Today").assertIsDisplayed()
    compose.onNodeWithText("Yesterday").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Build #42 SHA abc123").assertDoesNotExist()

    compose.onNodeWithText("Show details").performScrollTo().performClick()
    compose.onNodeWithText("Build #42 SHA abc123").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Hide details").performScrollTo().performClick()
    compose.onNodeWithText("Build #42 SHA abc123").assertDoesNotExist()

    compose.onNodeWithText("Production deploy").performScrollTo().performClick()
    assertEquals("t1", clickedEntryId)

    compose.onNodeWithText("Alert").performScrollTo().performClick()
    compose.onNodeWithText("Elevated latency").assertIsDisplayed()
    compose.onNodeWithText("Production deploy").assertDoesNotExist()

    compose.onNodeWithText("All").performScrollTo().performClick()
    compose.onNodeWithText("Production deploy").performScrollTo().assertIsDisplayed()
  }
}
