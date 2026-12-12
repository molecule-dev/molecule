package dev.molecule
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.swipe
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals

class ComponentsTest {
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
        MaterialTheme(content = content)
      }
    }
  }

  @Test
  fun signupPassesTrimmedIdentityAndUnmodifiedPassword() {
    var submitted = emptyList<String>()
    screen { MoleculeSignupForm { name, email, password -> submitted = listOf(name, email, password) } }
    compose.onNodeWithText("Username").performTextInput(" user ")
    compose.onNodeWithText("Email").performTextInput("user@example.test")
    compose.onNodeWithText("Password").performTextInput(" pass ")
    compose.onNodeWithText("Create account").performClick()
    compose.runOnIdle { assertEquals(listOf("user", "user@example.test", " pass "), submitted) }
  }

  @Test
  fun tableSortsBothDirections() {
    screen { MoleculeTable(listOf("Name"), listOf(listOf("Beta"), listOf("Alpha"))) }

    fun top(label: String) =
      compose
        .onNodeWithText(label)
        .fetchSemanticsNode()
        .boundsInRoot.top
    compose.onNodeWithText("Name").performClick()
    kotlin.test.assertTrue(top("Alpha") < top("Beta"))
    compose.onNodeWithText("Name ↑").performClick()
    kotlin.test.assertTrue(top("Beta") < top("Alpha"))
  }

  @Test
  fun translatedLabelsAndValuesComeFromPackagedResources() {
    val strings = runBlocking { loadStrings("fr") }
    assertEquals("Enregistrer", strings.t("common.save"))
    screen { MoleculeAppHeader(t("common.savedAt", values = mapOf("time" to "12:00"))) }
    compose.onNodeWithText("Saved at 12:00").assertIsDisplayed()
  }

  @Test
  fun editorTabsRetainUserEdits() {
    val editor = CodeEditor()
    editor.openFile(EditorFile("src/first.kt", ""))
    editor.openFile(EditorFile("src/second.kt", ""))
    screen { MoleculeCodeEditor(editor) }
    compose.onNodeWithText("src/second.kt").performTextInput("val result = 5")
    compose.onNodeWithText("first.kt").performClick()
    compose.onNodeWithText("src/first.kt").performTextInput("val initial = 1")
    compose.onNodeWithText("*second.kt").performClick()
    compose.onNodeWithText("val result = 5").assertIsDisplayed()
    compose.runOnIdle { assertEquals("src/second.kt", editor.activeFile) }
  }

  @Test
  fun formatToolbarChangesOnlySelectedText() {
    var value by mutableStateOf(TextFieldValue("Hello world", TextRange(0, 5)))
    screen { MoleculeRichTextEditor(value, { value = it }) }
    compose.onNodeWithText("Bold").performClick()
    compose.runOnIdle { assertEquals("<strong>Hello</strong> world", value.annotatedString.toRichHtml()) }
    compose.onNodeWithText("Clear formatting").performClick()
    compose.runOnIdle { assertEquals("Hello world", value.annotatedString.toRichHtml()) }
  }

  @Test
  fun stepperAcceptsOnlyReachableSelections() {
    val options = StepperOptions(listOf(Step("First", completed = true), Step("Second"), Step("Last")), linear = true)
    val instance = DefaultStepper.createStepper(options)
    screen { MoleculeStepper(options, instance) }
    compose.onNodeWithText("Last").performClick()
    compose.onNodeWithText("First").assertIsSelected()
    compose.onNodeWithText("Second").performClick()
    compose.onNodeWithText("Second").assertIsSelected()
  }

  @Test
  fun modalActionsAndToastDismissal() {
    var confirmed = false
    var dismissed = false
    var visible by mutableStateOf(true)
    screen {
      if (visible) {
        MoleculeModal("Confirm", "Apply", "Cancel", {
          confirmed = true
          visible = false
        }, { visible = false }) {
          androidx.compose.material3.Text("Review the changes")
        }
      } else {
        MoleculeToast("Done", "Close") { dismissed = true }
      }
    }
    compose.onNodeWithText("Review the changes").assertIsDisplayed()
    compose.onNodeWithText("Apply").performClick()
    compose.onNodeWithText("Done").assertIsDisplayed()
    compose.onNodeWithText("Close").performClick()
    compose.runOnIdle { assertEquals(true, confirmed && dismissed) }
  }

  @Test
  fun userMenuFallsBackToEmailAndDispatchesBothActions() {
    val events = mutableListOf<String>()
    val user = Account("1", "person@example.test", "")
    screen {
      MoleculeUserMenu(user, { events.add("settings") }, { events.add("logout") })
    }
    val language = runBlocking { loadStrings("en") }
    compose.onNodeWithText(user.email).performClick()
    compose.onNodeWithText(language.t("settings.title", "Settings")).performClick()
    compose.onNodeWithText(user.email).performClick()
    compose.onNodeWithText(language.t("settings.signOutDevice")).performClick()
    compose.runOnIdle { assertEquals(listOf("settings", "logout"), events) }
  }

  @Test fun breadcrumbOnlyNavigatesToAncestors() {
    val visited = mutableListOf<String>()
    screen {
      MoleculeBreadcrumb(listOf(BreadcrumbItem("Home", "/"), BreadcrumbItem("Library"), BreadcrumbItem("Now", "/now")), separator = {
        androidx.compose.material3.Text("|")
      }) { visited.add(it) }
    }
    compose.onNodeWithText("Home").performClick()
    compose.onNodeWithText("Library").assertHasNoClickAction()
    compose.onNodeWithText("Now").assertIsSelected().assertHasNoClickAction()
    compose.onAllNodesWithText("|").assertCountEquals(2)
    assertEquals(listOf("/"), visited)
  }

  @Test fun checklistReportsProgressAndOnlyTogglesEnabledItems() {
    var checked by mutableStateOf(false)
    val changes = mutableListOf<Pair<String, Boolean>>()
    screen {
      MoleculeChecklist(
        listOf(ChecklistItem("a", "Write", checked, "Draft"), ChecklistItem("b", "Review", true, disabled = true)),
        title = "Release",
      ) { id, next ->
        changes.add(id to next)
        checked = next
      }
    }
    compose.onNodeWithText("1 of 2 complete").assertIsDisplayed()
    compose.onNodeWithText("Review").assertIsNotEnabled()
    compose.onNodeWithText("Draft").assertIsDisplayed()
    compose.onNodeWithText("Write").performClick()
    compose.onNodeWithText("2 of 2 complete").assertIsDisplayed()
    compose.onNodeWithText("Write").performClick()
    assertEquals(listOf("a" to true, "a" to false), changes)
  }

  @Test fun disclosureSupportsControlledStateIndependentActionsAndShowMore() {
    var visible by mutableStateOf(false)
    var requested: Boolean? = null
    var action = false
    screen {
      MoleculeCollapsibleSection("Documents", expanded = visible, onExpandedChange = {
        requested = it
      }, badge = { androidx.compose.material3.Text("4") }, actions = {
        androidx.compose.material3.TextButton({
          action =
            true
        }) { androidx.compose.material3.Text("Edit") }
      }) {
        MoleculeShowMore(listOf("A", "B", "C", "D")) { androidx.compose.material3.Text(it) }
      }
    }
    compose.onNodeWithText("Edit").performClick()
    assertEquals(true, action)
    assertEquals(null, requested)
    compose.onNodeWithText("Documents").performClick()
    assertEquals(true, requested)
    compose.onNodeWithText("A").assertDoesNotExist()
    visible = true
    compose.onNodeWithText("C").assertIsDisplayed()
    compose.onNodeWithText("D").assertDoesNotExist()
    compose.onNodeWithText("Show 1 more").performClick()
    compose.onNodeWithText("D").assertIsDisplayed()
    compose.onNodeWithText("Show less").performClick()
    compose.onNodeWithText("D").assertDoesNotExist()
  }

  @Test fun disclosureRetainsLocalToggle() {
    screen {
      MoleculeCollapsibleSection("Details", defaultExpanded = true) { androidx.compose.material3.Text("Visible") }
    }
    compose.onNodeWithText("Visible").assertIsDisplayed()
    compose.onNodeWithText("Details").performClick()
    compose.onNodeWithText("Visible").assertDoesNotExist()
    compose.onNodeWithText("Details").performClick()
    compose.onNodeWithText("Visible").assertIsDisplayed()
  }

  private class TestClipboard : Clipboard {
    var saved: String? = null
    var deny = false

    override suspend fun write(value: String) {
      check(!deny)
      saved = value
    }

    override suspend fun read() = saved
  }

  @Test fun copyLinkReportsOnlySuccessfulCopiesAndClearsFeedback() {
    val clipboard = TestClipboard()
    var success = 0
    var failures = 0
    val url = "https://example.org/a?x=1&y=2"
    screen {
      MoleculeCopyLinkField(
        url,
        clipboard,
        label = "Share",
        feedbackMs = 5000,
        onCopied = { success++ },
        onFailure = { failures++ },
      )
    }
    compose.onNodeWithText("Share").assertIsDisplayed()
    clipboard.deny = true
    compose.onNodeWithText("Copy").performClick()
    compose.waitForIdle()
    assertEquals(1, failures)
    assertEquals(0, success)
    compose.onNodeWithText("Copied!").assertDoesNotExist()
    clipboard.deny = false
    compose.onNodeWithText("Copy").performClick()
    compose.onNodeWithText("Copied!").assertIsDisplayed()
    assertEquals(url, clipboard.saved)
    assertEquals(1, success)
    compose.mainClock.advanceTimeBy(5100)
    compose.onNodeWithText("Copy").assertIsDisplayed()
  }

  @Test fun codeBlockPreservesTrailingLinesAndCopiesOnlySource() {
    val clipboard = TestClipboard()
    val code = "val a = 1\nval b = 2\n"
    var show by mutableStateOf(true)
    screen { MoleculeCodeBlock(code, clipboard, filename = "sample.kt", language = "Kotlin", showLineNumbers = show, showCopy = show) }
    compose.onNodeWithText("sample.kt").assertIsDisplayed()
    compose.onNodeWithText("Kotlin").assertIsDisplayed()
    compose.onNodeWithText("1\n2\n3").assertIsDisplayed()
    compose.onNodeWithText("Copy").performClick()
    compose.onNodeWithText("Copied!").assertIsDisplayed()
    assertEquals(code, clipboard.saved)
    show = false
    compose.onNodeWithText("1\n2\n3").assertDoesNotExist()
    compose.onNodeWithText("Copied!").assertDoesNotExist()
    compose.onNodeWithText(code).assertIsDisplayed()
  }

  @Test fun commandPaletteSearchNarrowsResultsAndRunsSelectedCommand() {
    var picked = ""
    val group =
      CommandGroup(
        "tools",
        "Tools",
        listOf(
          CommandItem("find", "Find", keywords = listOf("locate")) {
            picked = "find"
            null
          },
          CommandItem("save", "Save") {
            picked = "save"
            null
          },
          CommandItem("locked", "Locked", disabled = true) { error("disabled") },
        ),
      )
    val palette = composeCommandPalette.createPalette(CommandOptions(listOf(group), placeholder = "Search here"))
    palette.open()
    screen { MoleculeCommandPalette(palette) }
    compose.onNodeWithText("Locked").assertIsNotEnabled()
    compose.onNodeWithText("Search here").performTextInput("locate")
    compose.onNodeWithText("Save").assertDoesNotExist()
    compose.onNodeWithText("Find").performClick()
    assertEquals("find", picked)
    compose.runOnIdle { palette.close() }
    compose.onNodeWithText("Find").assertDoesNotExist()
  }

  @Test fun dismissibleAnnouncementsSupportControlledAndLocalVisibility() {
    var dismissed = 0
    var clicked = false
    var controlled by mutableStateOf<Boolean?>(true)
    screen {
      MoleculeAnnouncementBar(
        "Saved",
        visible = controlled,
        action =
          MenuAction("review", "Review") {
            clicked = true
          },
        onDismiss = { dismissed++ },
      )
    }
    compose.onNodeWithText("Review").performClick()
    assertEquals(true, clicked)
    compose.onNodeWithText("Dismiss").performClick()
    compose.onNodeWithText("Saved").assertIsDisplayed()
    controlled = null
    compose.onNodeWithText("Dismiss").performClick()
    compose.onNodeWithText("Saved").assertDoesNotExist()
    assertEquals(2, dismissed)
  }

  @Test fun actionMenuRespectsDisabledAndClosesAfterSelection() {
    val selected = mutableListOf<String>()
    screen {
      MoleculeActionMenu(
        listOf(
          MenuAction("disabled", "Locked", disabled = true) { error("disabled") },
          MenuAction("delete", "Remove", destructive = true, divider = true) { selected.add("delete") },
        ),
      )
    }
    compose.onNodeWithText("Actions").performClick()
    compose.onNodeWithText("Locked").assertIsNotEnabled()
    compose.onNodeWithText("Remove").performClick()
    compose.onNodeWithText("Remove").assertDoesNotExist()
    assertEquals(listOf("delete"), selected)
  }

  @Test fun confirmationRequiresExplicitDismissalAndBlocksDuplicateActions() {
    var open by mutableStateOf(false)
    var loading by mutableStateOf(false)
    var confirmed = 0
    screen {
      MoleculeDangerZoneSection("Account", "This is permanent", "Erase", { open = true }, loading = loading)
      MoleculeConfirmDialog(open, "Are you sure?", "No undo", {
        confirmed++
        loading = true
      }, { open = false }, loading = loading)
    }
    compose.onNodeWithText("Confirm").assertDoesNotExist()
    compose.onNodeWithText("Erase").performClick()
    compose.onNodeWithText("Confirm").performClick()
    compose.onNodeWithText("Confirm").assertIsNotEnabled()
    compose.onNodeWithText("Cancel").assertIsNotEnabled()
    assertEquals(1, confirmed)
    loading = false
    compose.onNodeWithText("Cancel").performClick()
    compose.onNodeWithText("Confirm").assertDoesNotExist()
  }

  @Test fun settingsBarShowsSaveTimeAndBlocksReentry() {
    var saving by mutableStateOf(false)
    var cancelled = false
    screen {
      MoleculeSettingsActionsBar({
        saving = true
      }, onCancel = { cancelled = true }, loading = saving, savedAt = 0, now = 180000, failure = "Network unavailable")
    }
    compose.onNodeWithText("Saved 3m ago").assertIsDisplayed()
    compose.onNodeWithText("Network unavailable").assertIsDisplayed()
    compose.onNodeWithText("Cancel").performClick()
    assertEquals(true, cancelled)
    compose.onNodeWithText("Save changes").performClick()
    compose.onNodeWithText("Cancel").assertIsNotEnabled()
    compose.onNodeWithText("Saving…").assertIsNotEnabled()
  }

  @Test fun passwordMeterReportsScoreWithoutExposingThePassword() {
    val scores = mutableListOf<Int>()
    var password by mutableStateOf("")
    screen { MoleculePasswordStrengthMeter(password, showChecklist = true) { scores.add(it) } }
    compose.onNodeWithText("Very weak").assertIsDisplayed()
    compose.onNodeWithText("At least 12 characters").assertIsDisplayed()
    password = "Qv9!Xk8*Zm2?R"
    compose.onNodeWithText("Strong").assertIsDisplayed()
    compose.onNodeWithText(password).assertDoesNotExist()
    assertEquals(listOf(0, 4), scores)
  }

  @Test fun flagSwitchIdentifiesTheEnvironmentAndReportsRollout() {
    val updates = mutableListOf<Triple<String, String, Boolean>>()
    val flag =
      FlagDefinition(
        "search",
        "Search",
        FlagType.Percentage,
        listOf(FlagEnvironment("dev", "Development", true, 75), FlagEnvironment("prod", "Production", false)),
      )
    screen { MoleculeFeatureFlagRow(flag) { key, id, value -> updates.add(Triple(key, id, value)) } }
    compose.onNodeWithText("Percentage").assertIsDisplayed()
    compose.onNodeWithText("75%").assertIsDisplayed()
    compose.onNodeWithContentDescription("search in prod").performClick()
    compose.onNodeWithContentDescription("search in dev").performClick()
    assertEquals(listOf(Triple("search", "prod", true), Triple("search", "dev", false)), updates)
  }

  @Test fun sliderRoundsWithinBoundsAndResetsToZeroOrMinimum() {
    assertEquals(0.3, clampStep(0.29, -1.0, 1.0, 0.1))
    assertEquals(-1.0, clampStep(Double.NaN, -1.0, 1.0, 1.0))
    assertEquals(10.0, clampStep(30.0, 1.0, 10.0, 1.0))
    val changes = mutableListOf<Double>()
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeAdjustmentSlider("Gain", -2.0, unit = "dB") { changes.add(it) }
        MoleculeAdjustmentSlider("Level", 10.0, min = 3.0, bipolar = false, format = { "Level $it" }) { changes.add(it) }
      }
    }
    compose.onNodeWithText("-2dB").assertIsDisplayed()
    compose.onNodeWithText("Level 10.0").assertIsDisplayed()
    compose.onNodeWithText("Reset Gain").performClick()
    compose.onNodeWithText("Reset Level").performClick()
    assertEquals(listOf(0.0, 3.0), changes)
  }

  @Test fun dividersPlaceLabelsAtBothEdgesAndCenter() {
    screen {
      androidx.compose.foundation.layout.Column {
        for (align in DividerLabel.entries) MoleculeSectionDivider(align = align) { androidx.compose.material3.Text(align.name) }
        MoleculeSectionDivider()
      }
    }

    fun left(label: String) =
      compose
        .onNodeWithText(label)
        .fetchSemanticsNode()
        .boundsInRoot.left
    assertEquals(true, left("Start") < left("Center"))
    assertEquals(true, left("Center") < left("End"))
  }

  @Test fun dataTableSelectsOriginalRecordsAndSortsNumericCells() {
    val table =
      ComposeTables.createTable(
        TableOptions(
          listOf(10, 2, 30),
          listOf(
            TableColumn<Int>("number", "Count", {
              it.toString()
            }, naturalOrder()),
          ),
        ),
      )
    screen { MoleculeDataTable(table) }
    compose.onNodeWithText("Count").performClick()
    compose.onNodeWithText("Count ↑").assertIsDisplayed()
    assertEquals(listOf(2, 10, 30), table.rows.map { it.value })
    compose.onNodeWithContentDescription("Select row 2").performClick()
    assertEquals(listOf(2), table.selectedRows)
    compose.onNodeWithContentDescription("Select all").performClick()
    assertEquals(setOf(0, 1, 2), table.selectedIndices)
    compose.onNodeWithText("Count ↑").performClick()
    assertEquals(listOf(30, 10, 2), table.rows.map { it.value })
  }

  @Test fun tableCardSeparatesRowAndHeaderActionsAndAnnouncesEmptyState() {
    var rows by mutableStateOf(listOf("alpha", "beta"))
    var loading by mutableStateOf(true)
    var clicked = ""
    screen {
      MoleculeDataTableCard(
        listOf(TableColumn<String>("name", "Name", { it })),
        rows,
        {
          it
        },
        title = "Files",
        titleAction = {
          androidx.compose.material3.TextButton({ rows = emptyList() }) { androidx.compose.material3.Text("Clear table") }
        },
        loading = loading,
        emptyMessage = "No documents",
        onRowClick = { clicked = it },
      )
    }
    compose.onNodeWithText("alpha").assertDoesNotExist()
    compose.onNodeWithText("No documents").assertDoesNotExist()
    loading = false
    compose.onNodeWithText("beta").performClick()
    assertEquals("beta", clicked)
    compose.onNodeWithText("Clear table").performClick()
    compose.onNodeWithText("No documents").assertIsDisplayed()
    compose.onNodeWithText("alpha").assertDoesNotExist()
    assertEquals("beta", clicked)
  }

  @Test fun toolbarAndFooterSlotsAndRowActionsStayIndependent() {
    var rowClicks = 0
    var edits = 0
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeTableToolbar(left = {
          androidx.compose.material3.Text("Filters")
        }, right = { androidx.compose.material3.Text("Sort") }, below = { androidx.compose.material3.Text("Category") })
        MoleculeRowWithActions(isSelected = true, onClick = {
          rowClicks++
        }, actions = {
          androidx.compose.material3.TextButton({
            edits++
          }) { androidx.compose.material3.Text("Edit row") }
        }) { androidx.compose.material3.Text("Selected row") }
        MoleculeTableFooter(left = { androidx.compose.material3.Text("Total") }, right = { androidx.compose.material3.Text("More") })
      }
    }
    for (text in listOf("Filters", "Sort", "Category", "Total", "More")) compose.onNodeWithText(text).assertIsDisplayed()
    compose.onNodeWithText("Edit row").performClick()
    assertEquals(1, edits)
    assertEquals(0, rowClicks)
    compose.onNodeWithText("Selected row").assertIsSelected().performClick()
    assertEquals(1, rowClicks)
  }

  @Test fun miniCalendarRespectsControlledMonthAndDisabledDates() {
    val initial = kotlinx.datetime.LocalDate(2024, 12, 31)
    var month by mutableStateOf<kotlinx.datetime.LocalDate?>(initial)
    var requested: kotlinx.datetime.LocalDate? = null
    var picked by mutableStateOf(initial)
    var locale by mutableStateOf("en")
    screen {
      MoleculeMiniCalendar(picked, month, locale, { it.day == 25 }, { requested = it }) { picked = it }
    }
    compose.onNodeWithContentDescription("2024-12-31").assertIsSelected()
    compose.onNodeWithContentDescription("2024-12-25").assertIsNotEnabled()
    compose.onNodeWithContentDescription("Next month").performClick()
    compose.runOnIdle { assertEquals("2025-01-01", requested.toString()) }
    compose.onNodeWithText("December 2024").assertIsDisplayed()
    compose.runOnIdle {
      month = requested
      locale = "fr"
    }
    compose.onNodeWithText("janvier 2025").assertIsDisplayed()
    compose.onNodeWithContentDescription("2025-01-15").performClick().assertIsSelected()
    compose.runOnIdle {
      assertEquals("2025-01-15", picked.toString())
      month = null
    }
    compose.onNodeWithContentDescription("Previous month").performClick()
    compose.onNodeWithText("novembre 2024").assertIsDisplayed()
  }

  @Test fun classScheduleDistinguishesOverlapsEmptySlotsAndHiddenWeekends() {
    val events =
      listOf(
        ScheduleEvent("A", 1, 480, 555, "Chemistry"),
        ScheduleEvent("B", 1, 525, 600, "English"),
        ScheduleEvent("C", 6, 500, 600, "Sports"),
      )
    var clicked: ScheduleEvent? = null
    var slot: ScheduleSlot? = null
    screen {
      MoleculeClassSchedule(events, endHour = 11, showWeekendCols = false, onEventClick = { clicked = it }, onSlotClick = { slot = it })
    }
    compose.onNodeWithText("Sports").assertDoesNotExist()
    compose.onNodeWithText("Chemistry").performClick()
    assertEquals(events[0], clicked)
    compose.onNodeWithText("English").performClick()
    assertEquals(events[1], clicked)
    assertEquals(null, slot)
    compose.onNodeWithContentDescription("Empty slot, Mon 10:00").performClick()
    assertEquals(ScheduleSlot(1, 600), slot)
  }

  @Test fun dayTimelineRendersFractionalTimeAndClipsNonvisibleEvents() {
    var clicks = 0
    val events = listOf(DayEvent("a", "Teams", 9.5, 10.5, "Room B", onClick = { clicks++ }), DayEvent("b", "Dinner", 18.0, 19.0))
    screen { MoleculeDayTimeline(events, 9.0, 11.0) }
    compose.onNodeWithText("Dinner").assertDoesNotExist()
    compose.onNodeWithText("10 AM").assertIsDisplayed()
    compose.onNodeWithText("Room B").assertIsDisplayed()
    compose.onNodeWithContentDescription("Teams from 9:30 AM to 10:30 AM").performClick()
    assertEquals(1, clicks)
  }

  @Test fun addressFormatsMissingFieldsAndRoutesDialAndActions() {
    val address = Address("24 Garden", "Unit 4", "Boston", "MA", "02116", "USA")
    assertEquals(listOf("02116"), Address(postalCode = "02116").lines())
    var dialed = ""
    var inline by mutableStateOf(false)
    screen {
      MoleculeAddressDisplay(
        address,
        "Ada",
        "+1 555 0134",
        inline,
        leading = { Text("Home") },
        actions = { TextButton({ inline = true }) { Text("Condense") } },
        onDial = { dialed = it },
      )
    }
    compose.onNodeWithText("Home").assertIsDisplayed()
    compose.onNodeWithText("Ada").assertIsDisplayed()
    compose.onNodeWithText("Boston, MA 02116").assertIsDisplayed()
    compose.onNodeWithText("+1 555 0134").performClick()
    assertEquals("+1 555 0134", dialed)
    compose.onNodeWithText("Condense").performClick()
    compose.onNodeWithText("24 Garden, Unit 4, Boston, MA 02116, USA").assertIsDisplayed()
  }

  @Test fun comparisonFormatsDirectionFiltersNonfiniteAndSupportsCustomLabels() {
    assertEquals("▲ 4.3%", formatDeltaPercent(4.26))
    assertEquals("– 0.0%", formatDeltaPercent(0.0))
    var delta by mutableStateOf(-1.25)
    screen {
      MoleculeComparisonRow("Visitors", "40", "41", delta, "Week")
      MoleculeComparisonRow("Subscribers", "10", deltaPct = delta, formatDelta = { "custom $it" })
    }
    for (label in listOf("Visitors", "40", "41", "Week", "▼ 1.3%", "custom -1.25")) compose.onNodeWithText(label).assertIsDisplayed()
    compose.runOnIdle { delta = Double.NaN }
    compose.onNodeWithText("▼ 1.3%").assertDoesNotExist()
    compose.onNodeWithText("custom NaN").assertDoesNotExist()
  }

  @Test fun auditLogShowsDeltasAndClickControlsWithoutSpuriousSeparators() {
    val change = AuditLogEntry("1", "Ada", "renamed", "Today", "Site", "Draft", "Public", "Stage", "Trace")
    var selected by mutableStateOf(false)
    screen {
      if (!selected) {
        MoleculeAuditLogRow(change) { selected = true }
      } else {
        MoleculeAuditLogRow(change.copy(oldValue = null))
      }
    }
    for (label in listOf("Today · Stage", "Draft → Public", "Trace")) compose.onNodeWithText(label).assertIsDisplayed()
    compose.onNodeWithText("Ada renamed Site").performClick()
    compose.onNodeWithText("Public").assertIsDisplayed().assertHasNoClickAction()
    compose.onNodeWithText("Draft → Public").assertDoesNotExist()
  }

  @Test fun achievementTransitionsFromLockedThroughProgressToEarned() {
    var stage by mutableStateOf(0)
    screen {
      MoleculeAchievementCard(
        "Champion",
        "Three wins",
        stage == 2,
        "Monday",
        "Bronze",
        if (stage > 0) AchievementProgress(4.0, 3.0) else null,
        lockedLabel = "Not yet",
      ) { Text("Medal") }
    }
    for (label in listOf("Champion", "Three wins", "Bronze", "Medal", "Not yet"))compose.onNodeWithText(label).assertIsDisplayed()
    compose.runOnIdle { stage = 1 }
    val progress =
      androidx.compose.ui.test.SemanticsMatcher.expectValue(
        androidx.compose.ui.semantics.SemanticsProperties.ProgressBarRangeInfo,
        androidx.compose.ui.semantics
          .ProgressBarRangeInfo(1f, 0f..1f),
      )
    compose.onNode(progress).assertIsDisplayed()
    compose.runOnIdle { stage = 2 }
    compose.onNode(progress).assertDoesNotExist()
    compose.onNodeWithText("Earned Monday").assertIsDisplayed()
  }

  @Test fun emptyViewsAndHorizontalAndVerticalCallsToActionKeepSlots() {
    var stage by mutableStateOf(0)
    screen {
      when (stage) {
        0 -> MoleculeEmptyState("Empty", "No entries", icon = { Text("Mailbox") }) { TextButton({ stage++ }) { Text("Retry") } }
        1 -> MoleculeEmptyState(EmptyView("Offline", "Reconnect") { TextButton({ stage++ }) { Text("Connect") } })
        else ->
          MoleculeCtaCard("Start", "Add a contact", "New", stage == 2, media = {
            Text("Photo")
          }) { TextButton({ stage++ }) { Text("Create") } }
      }
    }
    compose.onNodeWithText("Mailbox").assertIsDisplayed()
    compose.onNodeWithText("No entries").assertIsDisplayed()
    compose.onNodeWithText("Retry").performClick()
    compose.onNodeWithText("Offline").assertIsDisplayed()
    compose.onNodeWithText("Connect").performClick()
    repeat(2) {
      for (label in listOf("Start", "Add a contact", "New", "Photo")) compose.onNodeWithText(label).assertIsDisplayed()
      compose.onNodeWithText("Create").performClick()
    }
    assertEquals(4, stage)
  }

  @Test fun distributionAnnouncesIndividualBucketsAndCanHideSummary() {
    var show by mutableStateOf(true)
    screen { MoleculeNpsDistribution(listOf(6, 7, 10, 10), show) }
    compose.onNodeWithText("NPS 25").assertIsDisplayed()
    compose.onNodeWithContentDescription("NPS distribution chart, 4 responses").assertIsDisplayed()
    compose.onNodeWithContentDescription("Score 6 (Detractor): 1").assertIsDisplayed()
    compose.onNodeWithContentDescription("Score 7 (Passive): 1").assertIsDisplayed()
    compose.onNodeWithContentDescription("Score 10 (Promoter): 2").assertIsDisplayed()
    compose.runOnIdle { show = false }
    compose.onNodeWithText("NPS 25").assertDoesNotExist()
    compose.onNodeWithContentDescription("Score 0 (Detractor): 0").assertIsDisplayed()
  }

  @Test fun biasRemainsAnnouncedWhenReducedToADot() {
    var compact by mutableStateOf(false)
    screen { MoleculeBiasIndicator(-0.4, 0.8, compact, "Source") }
    compose.onNodeWithText("Source").assertIsDisplayed()
    compose.onNodeWithText("Left-leaning").assertIsDisplayed()
    compose.onNodeWithText("Reliability: high").assertIsDisplayed()
    compose.runOnIdle { compact = true }
    compose.onNodeWithText("Left-leaning").assertDoesNotExist()
    compose.onNodeWithContentDescription("Left-leaning — Reliability: high").assertIsDisplayed()
  }

  @Test fun loyaltyProgressHonorsOverridesAndDisappearsAtTopTier() {
    var tier by mutableStateOf(LoyaltyTier.Bronze)
    screen { MoleculeLoyaltyTierBadge(tier, 75, 100, "Preferred") }
    compose.onNodeWithContentDescription("Bronze tier").assertIsDisplayed()
    compose.onNodeWithText("25 to Preferred").assertIsDisplayed()
    compose.onNodeWithContentDescription("Progress to Preferred").assertIsDisplayed()
    compose.runOnIdle { tier = LoyaltyTier.Platinum }
    compose.onNodeWithText("Top tier reached").assertIsDisplayed()
    compose.onNodeWithContentDescription("Progress to Preferred").assertDoesNotExist()
  }

  @Test fun definitionGridPreservesOddRowsAndIndependentHeaderActions() {
    var cols by mutableStateOf(2)
    val fields =
      listOf(DefinitionField("First", "Ana") { Text("Person") }, DefinitionField("Status", "Active"), DefinitionField("Teams", "Five"))
    screen {
      MoleculeInfoCard("Account", fields, cols, icon = { Text("Profile") }, actions = { TextButton({ cols = 3 }) { Text("Expand") } })
    }
    for (label in listOf(
      "Account",
      "Profile",
      "Person",
      "First",
      "Ana",
      "Status",
      "Active",
      "Teams",
      "Five",
    )) {
      compose.onNodeWithText(label).assertIsDisplayed()
    }
    compose.onNodeWithText("Expand").performClick()
    assertEquals(3, cols)
    compose.onNodeWithText("Five").assertIsDisplayed()
  }

  @Test fun leaderboardSupportsMedalsCurrentPlayerAndAnEmptyListAfterReset() {
    var players by mutableStateOf(listOf(LeaderboardEntry(1, "Ana", "70", 2, "Ada", true), LeaderboardEntry(4, "Ben", "55", -1)))
    var player = ""
    screen {
      MoleculeLeaderboardList(players, "Ranking", actions = {
        TextButton({ players = emptyList() }) { Text("Reset scores") }
      }, emptyState = { Text("No players") }) { entry ->
        MoleculeLeaderboardRow(entry) { player = entry.name }
      }
    }
    for (label in listOf("Ranking", "🥇", "▲ 2", "▼ 1", "#4", "55", "Ada"))compose.onNodeWithText(label).assertIsDisplayed()
    compose.onNodeWithText("Ana").assertIsSelected().performClick()
    assertEquals("Ana", player)
    compose.onNodeWithText("Reset scores").performClick()
    compose.onNodeWithText("No players").assertIsDisplayed()
    compose.onNodeWithText("Ben").assertDoesNotExist()
  }

  @Test fun activityFeedGroupsKeepIconsAndEmptyStateReplacesFooter() {
    val items = listOf(ActivityItem("a", "Jo", "opened", "Now", "Report", "Read this", avatar = { Text("Face") }, icon = { Text("Flag") }))
    var grouped by mutableStateOf(true)
    screen {
      if (grouped) {
        MoleculeActivityFeedGroup("Today", items)
      } else {
        MoleculeActivityFeed(emptyList(), emptyState = { Text("No activity") }, footer = { Text("More activity") })
      }
    }
    for (label in listOf("Today", "Face", "Flag", "Jo opened Report", "Read this", "Now"))compose.onNodeWithText(label).assertIsDisplayed()
    compose.runOnIdle { grouped = false }
    compose.onNodeWithText("No activity").assertIsDisplayed()
    compose.onNodeWithText("More activity").assertDoesNotExist()
  }

  @OptIn(kotlin.time.ExperimentalTime::class)
  @Test
  fun notificationLinksAndTimeLabelsRespectMissingDestinations() {
    val instant = kotlin.time.Instant.parse("2024-06-02T12:00:00Z")
    assertEquals("0m", relativeShort("2024-06-03T00:00:00Z", instant))
    assertEquals("59m", relativeShort("2024-06-02T11:00:01Z", instant))
    assertEquals("", relativeShort("invalid", instant))
    var target = ""
    screen {
      MoleculeNotificationFeed(
        listOf(
          FeedItem("1", "Ready", "Report ready", "2024-06-02T11:00:00Z", "/reports", true) { Text("Icon") },
          FeedItem("2", "Closed", "Done", "2024-06-01T12:00:00Z"),
        ),
        "Updates",
        instant,
      ) { target = it }
    }
    compose.onNodeWithContentDescription("Updates").assertIsDisplayed()
    compose.onNodeWithText("1h").assertIsDisplayed()
    compose.onNodeWithText("1d").assertIsDisplayed()
    compose.onNodeWithText("Done").assertHasNoClickAction()
    compose.onNodeWithText("Ready").performClick()
    assertEquals("/reports", target)
  }

  @Test fun orderTimelineKeepsCurrentMilestoneWhenSwitchingOrientation() {
    var orientation by mutableStateOf(Orientation.Horizontal)
    screen {
      MoleculeOrderTimeline(
        listOf(
          OrderMilestone("1", "Paid", completed = true),
          OrderMilestone("2", "Shipped", "Today", current = true),
          OrderMilestone("3", "Delivered"),
        ),
        "Due tomorrow",
        orientation,
      )
    }
    compose.onNodeWithText("Shipped").assertIsSelected()
    compose.onNodeWithText("Due tomorrow").assertIsDisplayed()
    compose.runOnIdle { orientation = Orientation.Vertical }
    for (label in listOf("Paid", "Today", "Delivered"))compose.onNodeWithText(label).assertIsDisplayed()
    compose.onNodeWithText("Shipped").assertIsSelected()
  }

  @Test fun virtualListOnlyComposesVisibleRowsAndScrollsToTheLastItem() {
    val model = Virtualizer(100, VirtualScrollOptions(500, { 32 }, overscan = 1))
    screen {
      MoleculeVirtualList(
        model,
        androidx.compose.ui.Modifier
          .size(160.dp, 96.dp),
      ) { entry ->
        Text(
          "Item ${entry.index}",
          androidx.compose.ui.Modifier
            .height(32.dp),
        )
      }
    }
    compose.onNodeWithText("Item 0").assertIsDisplayed()
    compose.onNodeWithText("Item 499").assertDoesNotExist()
    compose.runOnIdle { runBlocking { model.scrollToIndex(499, ScrollAlignment.End) } }
    compose.onNodeWithText("Item 499").assertIsDisplayed()
    compose.onNodeWithText("Item 0").assertDoesNotExist()
  }

  @Test fun twoFactorEnrollmentClearsSetupOnCancellationAndRequiresConfirmation() {
    val actions = mutableListOf<String>()
    val auth =
      AuthClient(
        Transport { _, path, data, _ ->
          when (path) {
            "users/log-in" -> Reply(Json.parseToJsonElement("""{"user":{"id":"member"},"twoFactorEnabled":false}""").jsonObject)
            "users/member/verify-two-factor" -> {
              val action = data?.get("action").toString().trim('"')
              actions.add(action)
              if (action != "setup" && data?.get("token").toString().trim('"') != "123456")throw RequestFailure(403)
              val response =
                if (action ==
                  "setup"
                ) {
                  """{"secret":"test-enrollment-value"}"""
                } else {
                  """{"twoFactorEnabled":${action == "enable"}}"""
                }
              Reply(Json.parseToJsonElement(response).jsonObject)
            }
            else -> error("unexpected endpoint")
          }
        },
        true,
      )
    runBlocking { auth.login("member", "unused") }
    screen {
      val account by auth.user.collectAsState()
      MoleculeTwoFactorSettings(requireNotNull(account), auth)
    }
    compose.onNodeWithText("Enable two-factor authentication").performClick()
    compose.onNodeWithText("test-enrollment-value").assertIsDisplayed()
    compose.onNodeWithText("Cancel").performClick()
    compose.onNodeWithText("test-enrollment-value").assertDoesNotExist()
    compose.onNodeWithText("Enable two-factor authentication").performClick()
    compose.onNodeWithText("Verify & enable").assertIsNotEnabled()
    compose.onNodeWithText("Authentication code").performTextInput("999999")
    compose.onNodeWithText("Verify & enable").performClick()
    compose.onNodeWithText("Request failed").assertIsDisplayed()
    assertEquals(false, auth.user.value?.twoFactorEnabled)
    compose.onNodeWithText("Authentication code").performTextInput("123456")
    compose.onNodeWithText("Verify & enable").performClick()
    compose.onNodeWithText("test-enrollment-value").assertDoesNotExist()
    compose.onNodeWithText("Disable two-factor authentication").performClick()
    compose.onNodeWithText("Authentication code").performTextInput("123456")
    compose.onNodeWithText("Disable").performClick()
    compose.onNodeWithText("Enable two-factor authentication").assertIsDisplayed()
    assertEquals(false, auth.user.value?.twoFactorEnabled)
    assertEquals(listOf("setup", "setup", "enable", "enable", "disable"), actions)
  }

  @Test fun nativeChartDrawsEveryModeWithAccessibleSeriesAndInteractiveLegend() {
    val series = ChartSeries("s", "Total", listOf(ChartPoint(0.0, -1.0), ChartPoint(1.0, 2.0), ChartPoint(2.0, 3.0)))
    val model = composeCharts.createChart(ChartConfig(ChartType.Line, "Summary", listOf(series), listOf("A", "B", "C")))
    screen {
      MoleculeChartCard("Activity", "Recent", summary = { Text("Revenue") }, footer = { Text("Monthly") }) { MoleculeChart(model) }
    }
    for (type in ChartType.entries) {
      compose.runOnIdle { model.update(model.config.copy(type = type, title = type.name)) }
      compose.onNodeWithContentDescription(type.name + " · Total A = -1.0 B = 2.0 C = 3.0").assertIsDisplayed()
    }
    compose.onNodeWithText("Total").performClick()
    compose.onNodeWithText("No data").assertIsDisplayed()
    compose.onNodeWithText("Total").performClick()
    compose.onNodeWithText("No data").assertDoesNotExist()
    compose.runOnIdle { model.destroy() }
    compose.onNodeWithText("Total").assertDoesNotExist()
    compose.onNodeWithText("Monthly").assertIsDisplayed()
  }

  @Test fun verticalChartLegendPreservesValuesAndActionSlots() {
    var selected = ""
    screen {
      MoleculeChartCard("Weather", actions = { TextButton({ selected = "header" }) { Text("Details") } }) {
        MoleculeChartLegend(listOf(ChartLegendItem("r", "Rain", MaterialTheme.colorScheme.primary, "24 mm", true)), vertical = true) {
          selected = it
        }
      }
    }
    compose.onNodeWithText("Weather").assertIsDisplayed()
    compose.onNodeWithText("24 mm").performClick()
    assertEquals("r", selected)
    compose.onNodeWithText("Details").performClick()
    assertEquals("header", selected)
  }

  @Test fun chapterSelectionSeeksAcrossHourBoundariesAndRetainsTrailingActions() {
    var position by mutableStateOf(1.0)
    var empty by mutableStateOf(false)
    val chapters = listOf(Chapter("a", "Start", 0.0), Chapter("b", "Finale", 3661.0) { Text("Cover") })
    screen {
      MoleculeChapterList(if (empty)emptyList() else chapters, position, { position = it }) {
        if (it.id == "b")TextButton({ empty = true }) { Text("Clear chapters") }
      }
    }
    compose.onNodeWithText("Start").assertIsSelected()
    compose.onNodeWithText("1:01:01").performClick()
    assertEquals(3661.0, position)
    compose.onNodeWithText("Finale").assertIsSelected()
    compose.onNodeWithText("Clear chapters").performClick()
    compose.onNodeWithText("No chapters available for this episode.").assertIsDisplayed()
  }

  @Test fun transportControlsShowCurrentStateAndDisableUnavailableActions() {
    var playing by mutableStateOf(false)
    var recording by mutableStateOf(false)
    var loop by mutableStateOf(false)
    screen {
      MoleculeTransportBar(
        playing,
        { playing = !playing },
        { playing = false },
        recording,
        canStop = playing,
        canSkip = false,
        loop = loop,
        onSkipBack = { error("disabled") },
        onSkipForward = { error("disabled") },
        onRecordToggle = { recording = !recording },
        onLoopToggle = { loop = !loop },
        timeDisplay = { Text("1:20") },
        extras = { Text("Studio") },
      )
    }
    for (label in listOf("Stop", "Skip backward", "Skip forward"))compose.onNodeWithText(label).assertIsNotEnabled()
    compose.onNodeWithText("Play").performClick()
    compose.onNodeWithText("Pause").assertIsDisplayed()
    compose.onNodeWithText("Stop").performClick()
    compose.onNodeWithText("Record").performClick()
    compose.onNodeWithText("Stop recording").assertIsSelected()
    compose.onNodeWithText("Enable loop").performClick()
    compose.onNodeWithText("Disable loop").assertIsSelected()
    compose.onNodeWithText("Studio").assertExists()
    compose.onNodeWithText("1:20").assertExists()
    assertEquals(false, playing)
  }

  @Test fun nowPlayingUsesTrackStateAndRoutesSeekAndVolumeIndependently() {
    var track by mutableStateOf<PlayingTrack?>(PlayingTrack("1", "River", "Artist") { Text("Picture") })
    var volume by mutableStateOf(0.75f)
    var position by mutableStateOf(60.0)
    var playing by mutableStateOf(false)
    screen {
      MoleculeNowPlayingBar(
        track,
        playing,
        position,
        120.0,
        { playing = true },
        { playing = false },
        { position = it },
        onNext = { track = null },
        onPrev = { position = 0.0 },
        volume = volume,
        onVolumeChange = { volume = it },
        trailing = { Text("Queue") },
      )
    }
    compose.onNodeWithText("Artist").assertIsDisplayed()
    compose.onNodeWithContentDescription("Artwork for River").assertIsDisplayed()
    compose.onNodeWithText("Play").performClick()
    compose.onNodeWithText("Pause").performClick()
    compose.onNodeWithContentDescription("Seek").performSemanticsAction(SemanticsActions.SetProgress) { it(0.25f) }
    compose.onNodeWithContentDescription("Volume").performSemanticsAction(SemanticsActions.SetProgress) { it(0.5f) }
    assertEquals(0.5f, volume)
    assertEquals(30.0, position)
    compose.onNodeWithText("0:30 / 2:00").assertIsDisplayed()
    compose.onNodeWithText("Previous track").performClick()
    assertEquals(0.0, position)
    compose.onNodeWithText("Next track").performClick()
    compose.onNodeWithText("Nothing playing").assertIsDisplayed()
  }

  @Test fun waveformHandlesPeakRangesAndAccessibleSeeking() {
    var position by mutableStateOf(0.0)
    var samples by mutableStateOf(listOf(0f, -1f, 0.5f, 1f, Float.NaN))
    screen { MoleculeAudioWaveform(samples, 50.0, position, listOf(WaveformRegion("intro", -1.0, 5.0))) { position = it } }
    val node = compose.onNodeWithContentDescription("Audio waveform")
    node.performSemanticsAction(SemanticsActions.SetProgress) { it(12.5f) }
    assertEquals(12.5, position)
    node.performTouchInput { click(center) }
    assertEquals(25.0, position, 0.1)
    assertEquals(0.0, seekTimeFromClick(-1f, 100f, 20.0))
    assertEquals(20.0, seekTimeFromClick(110f, 100f, 20.0))
    assertEquals(0.0, seekTimeFromClick(50f, 0f, 20.0))
    compose.runOnIdle { samples = emptyList() }
    compose.onNodeWithText("No waveform data available.").assertIsDisplayed()
  }

  @OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)
  @Test
  fun filmstripKeepsNearestThumbnailsAndSnapsSeekAndKeyboardInput() {
    assertEquals(24, timeToFrame(1.0, 24.0))
    assertEquals(0, timeToFrame(Double.NaN, 24.0))
    assertEquals(0.0, frameToTime(3, 0.0))
    assertEquals(1000, filmstripTicks(12.0, 1001).size)
    assertEquals(listOf(0.0, 5.0, 10.0), filmstripTicks(10.0, 3).map { it.time })
    var position by mutableStateOf(1.0)
    val images = listOf(Thumbnail(0.0) { Text("Open") }, Thumbnail(9.0) { Text("End") })
    screen { MoleculeVideoScrubber(10.0, position, 24.0, images, thumbnailCount = 3) { position = it } }
    compose.onAllNodesWithText("End").assertCountEquals(2)
    compose.onNodeWithContentDescription("Frame 24 of 240").assertIsDisplayed()
    val node = compose.onNodeWithContentDescription("Filmstrip — playhead at 1.00s (frame 24)")
    node.performSemanticsAction(SemanticsActions.RequestFocus)
    node.performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionRight) }
    compose.waitForIdle()
    assertEquals(25.0 / 24, position)
    compose.onNodeWithContentDescription("Frame 25 of 240").assertIsDisplayed()
    compose.onNodeWithContentDescription("Filmstrip — playhead at 1.04s (frame 25)").performSemanticsAction(SemanticsActions.SetProgress) {
      it(2.01f)
    }
    assertEquals(2.0, position)
  }

  @Test fun kanbanSupportsAccessibleMovesAndHonorsFullColumns() {
    val board =
      DefaultKanban.createBoard(
        KanbanOptions(
          listOf(
            KanbanColumn("a", "Open", listOf(KanbanCard("x", "Release"))),
            KanbanColumn("b", "Ready"),
            KanbanColumn("c", "Blocked", limit = 0),
          ),
          {},
        ),
      )
    var clicked = ""
    screen {
      MoleculeKanbanBoard(
        board,
        { it },
        onCardClick = {
          card,
          _,
          ->
          clicked = card.id
        },
        body = { Text("Task body") },
        cardFooter = { Text("Card notes") },
        headerActions = { Text("Header " + it.id) },
        footer = { Text("Footer " + it.id) },
      )
    }
    compose.onNodeWithText("Header a").assertIsDisplayed()
    compose.onNodeWithText("Footer a").assertIsDisplayed()
    compose.onNodeWithText("Task body").assertIsDisplayed()
    compose.onNodeWithText("Card notes").performClick()
    assertEquals("x", clicked)
    val actions = compose.onNodeWithText("Release").fetchSemanticsNode().config[SemanticsActions.CustomActions]
    assertEquals(listOf("Move to Ready"), actions.map { it.label })
    compose.runOnIdle { assertEquals(true, actions.single().action()) }
    compose.waitForIdle()
    assertEquals("b", board.findCard("x")?.columnId)
  }

  @Test fun rolesRecomposeAndRestoreTheSystemFont() {
    val book = FontBook()
    book.setFont("@molecule/app-fonts-inter")
    book.setFont("@molecule/app-fonts-dm-mono")
    book.setFont("@molecule/app-fonts-eb-garamond")
    screen {
      CompositionLocalProvider(LocalFonts provides book) {
        androidx.compose.foundation.layout.Column {
          for (role in FontRole.entries) {
            val selected = book.getFont(role)
            Text(selected?.family ?: role.name, fontFamily = moleculeFont(role))
          }
        }
      }
    }
    for (name in listOf("Inter", "DM Mono", "EB Garamond"))compose.onNodeWithText(name).assertIsDisplayed()
    compose.runOnIdle { book.setFont("@molecule/app-fonts-lato") }
    compose.onNodeWithText("Lato").assertIsDisplayed()
    compose.onNodeWithText("DM Mono").assertIsDisplayed()
    compose.onNodeWithText("Inter").assertDoesNotExist()
    compose.runOnIdle { book.resetFonts() }
    for (role in FontRole.entries)compose.onNodeWithText(role.name).assertIsDisplayed()
  }

  @Test fun flashcardGradesOnceAndHidesTheAnswerAfterEachGrade() {
    val grades = mutableListOf<StudyGrade>()
    screen { MoleculeFlashcardCard({ Text("Question") }, { Text("Answer") }, { grades.add(it) }, progress = { Text("4 / 8") }) }
    compose.onNodeWithText("4 / 8").assertIsDisplayed()
    for (grade in StudyGrade.entries) {
      compose.onNodeWithText("Question").assertIsDisplayed()
      compose.onNodeWithText("Answer").assertDoesNotExist()
      compose.onNodeWithText("Show answer").performClick()
      compose.onNodeWithText("Answer").assertIsDisplayed()
      compose.onNodeWithText(grade.name).performClick()
    }
    compose.onNodeWithText("Question").assertIsDisplayed()
    assertEquals(StudyGrade.entries.toList(), grades)
  }

  @Test fun streakTrimsOldDaysAndKeepsAccessibleCounts() {
    val days = List(4) { StreakDay(kotlinx.datetime.LocalDate(2025, 2, it + 1), it) }
    screen { MoleculeHabitStreakCard("Walk", 3, 6, 24, days, 3) { Text("Badge") } }
    for (label in listOf("Walk", "Badge", "3 day streak", "6 best", "24 total"))compose.onNodeWithText(label).assertIsDisplayed()
    compose.onNodeWithContentDescription("2025-02-01: 0").assertDoesNotExist()
    compose.onNodeWithContentDescription("2025-02-04: 3").assertIsDisplayed()
  }

  @Test fun heatmapFillsMissingDatesAndExposesQuantilesAndPayloads() {
    val data = List(5) { HeatmapDay(kotlinx.datetime.LocalDate(2025, 1, it + 1), 1.0 + it, "Day $it") }
    val start = kotlinx.datetime.LocalDate(2024, 12, 30)
    val end = kotlinx.datetime.LocalDate(2025, 1, 5)
    val week = heatmapWeeks(data, start, end, 1).single()
    assertEquals(listOf(0, 0, 1, 1, 2, 3, 4), week.map { it?.bucket })
    assertEquals(2, heatmapWeeks(data, start, end).size)
    assertEquals(listOf(1.0, 1.0, 1.0, 1.0), quantileThresholds(emptyList()))
    var clicked: HeatmapCell? = null
    screen { MoleculeHeatmap(data, start, end, weekStartsOn = 1, showWeekdayLabels = true, onCellClick = { clicked = it }) }
    compose.onNodeWithContentDescription("Activity heatmap").assertIsDisplayed()
    compose.onNodeWithContentDescription("2024-12-30: 0").assertIsDisplayed()
    compose.onNodeWithContentDescription("2025-01-05: 5").performClick()
    assertEquals("Day 4", clicked?.payload)
    assertEquals(4, clicked?.bucket)
  }

  @Test fun quizRevealsVerdictAndLocksSelectionOnSubmit() {
    val answers = mutableListOf<Pair<String, Boolean?>>()
    screen {
      MoleculeQuizCard(
        { Text("Choose one") },
        listOf(QuizOption("a") { Text("One") }, QuizOption("b") { Text("Two") }),
        "b",
        { id, correct -> answers.add(id to correct) },
        { Text("2 of 5") },
        { Text("10s") },
        { Text("Explanation") },
      )
    }
    for (label in listOf("2 of 5", "10s", "Choose one"))compose.onNodeWithText(label).assertIsDisplayed()
    compose.onNodeWithText("Submit answer").assertIsNotEnabled()
    compose.onNodeWithText("Two").performClick()
    compose.onNodeWithText("One").performClick().assertIsSelected()
    compose.onNodeWithText("Explanation").assertDoesNotExist()
    compose.onNodeWithText("Submit answer").performClick().assertDoesNotExist()
    compose.onNodeWithText("Two").assertIsNotEnabled()
    for (label in listOf("Correct", "Incorrect", "Explanation"))compose.onNodeWithText(label).assertIsDisplayed()
    assertEquals(listOf<Pair<String, Boolean?>>("a" to false), answers)
  }

  @Test fun quizSupportsUngradedAnswers() {
    var response: Pair<String, Boolean?>? = null
    screen {
      MoleculeQuizCard({ Text("Survey") }, listOf(QuizOption("y") { Text("Yep") }), onAnswer = {
        id,
        correct,
        ->
        response = id to correct
      })
    }
    compose.onNodeWithText("Yep").performClick()
    compose.onNodeWithText("Submit answer").performClick()
    assertEquals<Pair<String, Boolean?>?>("y" to null, response)
    compose.onNodeWithText("Correct").assertDoesNotExist()
    compose.onNodeWithText("Incorrect").assertDoesNotExist()
  }

  @Test fun votingCanToggleReverseAndDeferToAnExternalVote() {
    val votes = mutableListOf<Vote>()
    var external by mutableStateOf<Vote?>(null)
    var disabled by mutableStateOf(false)
    screen { MoleculeVoteCluster(-3, external, Vote.Up, disabled, horizontal = external != null) { votes.add(it) } }
    compose.onNodeWithText("-3").assertIsDisplayed()
    for (label in listOf("Remove upvote", "Downvote", "Upvote"))compose.onNodeWithContentDescription(label).performClick()
    external = Vote.Down
    repeat(2) { compose.onNodeWithContentDescription("Remove downvote").performClick() }
    disabled = true
    compose.onNodeWithContentDescription("Upvote").assertIsNotEnabled()
    assertEquals(listOf(Vote.None, Vote.Down, Vote.Up, Vote.None, Vote.None), votes)
  }

  @Test fun cookieChoicesRetainRequiredEntriesAndDismissAfterCallbacks() {
    val events = mutableListOf<String>()
    var consent = emptyMap<String, Boolean>()
    var visible by mutableStateOf(false)
    screen {
      MoleculeCookieBanner(
        listOf(
          CookieCategory("site", "Essential", required = true),
          CookieCategory("stats", "Analytics", "Traffic", defaultEnabled = true),
          CookieCategory("ads", "Advertising"),
        ),
        { events.add("accept") },
        { events.add("reject") },
        {
          consent = it
          events.add("save")
        },
        visible = visible,
        onDismiss = { events.add("dismiss") },
      )
    }
    compose.onNodeWithText("Customize").assertDoesNotExist()
    visible = true
    compose.onNodeWithText("Customize").performClick()
    compose.onNodeWithContentDescription("Essential").assertIsNotEnabled()
    compose.onNodeWithText("Traffic").assertIsDisplayed()
    compose.onNodeWithContentDescription("Analytics").performClick()
    compose.onNodeWithContentDescription("Advertising").performClick()
    compose.onNodeWithText("Hide details").performClick()
    compose.onNodeWithText("Save preferences").assertDoesNotExist()
    compose.onNodeWithText("Customize").performClick()
    compose.onNodeWithText("Save preferences").performClick()
    assertEquals(mapOf("site" to true, "stats" to false, "ads" to true), consent)
    compose.onNodeWithText("Reject all").performClick()
    compose.onNodeWithText("Accept all").performClick()
    assertEquals(listOf("save", "dismiss", "reject", "dismiss", "accept", "dismiss"), events)
  }

  @Test fun mapOffersMarkerSelectionWithoutPointerCoordinates() {
    val map = composeMaps.createMap(Viewport(GeoPoint(0.0, 0.0), 1.0))
    val point = GeoPoint(1.0, 2.0)
    map.addMarker(MapPin("port", Marker(point, "Harbour"), "Ferry terminal"))
    map.addShape(MapShape("area", DrawingTool.Polygon, listOf(point, GeoPoint(0.0, 2.0), GeoPoint(1.0, 3.0))))
    screen { MoleculeMap(map) }
    compose.onNodeWithText("Harbour").performClick()
    compose.onNodeWithText("Ferry terminal").assertIsDisplayed()
    compose.onNodeWithText("Close popup").performClick()
    compose.onNodeWithText("Ferry terminal").assertDoesNotExist()
    assertEquals(null, map.popup)
  }

  @Test fun audioPlayerExposesCaptionsSeekingMutePauseAndCompletion() {
    val calls = mutableListOf<String>()
    val player =
      object : AudioPlayer {
        override var positionMs = 0L
        override val durationMs = 10000L

        override suspend fun play() {
          calls.add("play")
        }

        override fun pause() {
          calls.add("pause")
        }

        override fun seek(positionMs: Long) {
          this.positionMs = positionMs
        }

        override fun volume(level: Float) {
          calls.add("volume $level")
        }

        override fun close() {
          calls.add("close")
        }
      }
    val cues = listOf(WebVttCue(0.0, 1.0, "Opening"), WebVttCue(5.0, 9.0, "Second verse"))
    screen { MoleculeAudioPlayer(player, "Track", "Artist", captions = cues, defaultMuted = true, onEnded = { calls.add("ended") }) }
    compose.onNodeWithText("Opening").assertIsDisplayed()
    compose.onNodeWithText("Unmute").performClick()
    compose.onNodeWithContentDescription("Seek").performSemanticsAction(SemanticsActions.SetProgress) { it(6000f) }
    compose.onNodeWithText("Second verse").assertIsDisplayed()
    assertEquals(6000L, player.positionMs)
    compose.onNodeWithText("Play").performClick()
    compose.onNodeWithText("Pause").performClick()
    compose.onNodeWithText("Play").performClick()
    compose.runOnIdle { player.positionMs = player.durationMs }
    compose.mainClock.advanceTimeBy(250)
    compose.onNodeWithText("Play").assertIsDisplayed()
    compose.onNodeWithText("Second verse").assertDoesNotExist()
    assertEquals(listOf("volume 0.0", "volume 1.0", "play", "pause", "play", "ended"), calls)
  }

  @OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)
  @Test
  fun inlineEditingCancelsRestoresCommittedTextAndRetriesFailures() {
    var current by mutableStateOf("Initial")
    val attempts = mutableListOf<String>()
    screen {
      MoleculeInlineEdit(current) {
        attempts.add(it)
        if (attempts.size == 1)error("Offline")
        current = it
      }
    }
    compose.onNodeWithText("Initial").performClick()
    compose.onNodeWithContentDescription("Edit").performTextReplacement("Ignore")
    compose.onNodeWithContentDescription("Edit").performKeyInput { pressKey(androidx.compose.ui.input.key.Key.Escape) }
    compose.onNodeWithText("Initial").performClick()
    compose.onNodeWithContentDescription("Edit").performTextReplacement("Revised")
    compose.onNodeWithContentDescription("Edit").performKeyInput { pressKey(androidx.compose.ui.input.key.Key.Enter) }
    compose.onNodeWithText("Could not save changes").assertIsDisplayed()
    compose.onNodeWithText("Save").performClick()
    compose.onNodeWithText("Revised").assertIsDisplayed()
    compose.onNodeWithText("Save").assertDoesNotExist()
    assertEquals(listOf("Revised", "Revised"), attempts)
    assertEquals("Revised", current)
  }

  @OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)
  @Test
  fun tagEntryTrimsDeduplicatesAndRespectsLimitsAndKeyboardRemoval() {
    var tags by mutableStateOf(emptyList<String>())
    screen {
      androidx.compose.foundation.layout
        .Column { MoleculeTagInput(tags, { tags = it }, placeholder = "Tags", maxTags = 2) }
    }
    val field = compose.onNodeWithText("Tags")
    field.performClick()

    fun add(
      raw: String,
      key: androidx.compose.ui.input.key.Key,
    ) {
      field.performTextInput(raw)
      field.performKeyInput { pressKey(key) }
      compose.waitForIdle()
    }
    add("  Tea ", androidx.compose.ui.input.key.Key.Enter)
    add("Tea", androidx.compose.ui.input.key.Key.Comma)
    add("Cake", androidx.compose.ui.input.key.Key.Tab)
    add("Discard", androidx.compose.ui.input.key.Key.Enter)
    assertEquals(listOf("Tea", "Cake"), tags)
    field.performKeyInput { pressKey(androidx.compose.ui.input.key.Key.Backspace) }
    compose.onNodeWithContentDescription("Remove Cake").assertDoesNotExist()
    compose.onNodeWithContentDescription("Remove Tea").performClick()
    compose.waitForIdle()
    assertEquals(emptyList(), tags)
  }

  @OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)
  @Test
  fun ratingRequiresCommentAndWrapsKeyboardNavigation() {
    val submissions = mutableListOf<Pair<Int, String>>()
    screen { MoleculeRatingForm(requireComment = true, title = "Review") { stars, comment -> submissions.add(stars to comment) } }
    compose.onNodeWithText("Submit review").assertIsNotEnabled()
    compose.onNodeWithContentDescription("1 of 5").performClick().assertIsSelected()
    compose.onNodeWithContentDescription("1 of 5").performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionLeft) }
    compose.onNodeWithContentDescription("5 of 5").assertIsSelected()
    compose.onNodeWithContentDescription("5 of 5").performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionRight) }
    compose.onNodeWithContentDescription("1 of 5").assertIsSelected()
    compose.onNodeWithContentDescription("4 of 5").performClick()
    compose.onNodeWithText("Submit review").assertIsNotEnabled()
    compose.onNodeWithContentDescription("Comment").performTextInput("  Nice  ")
    compose.onNodeWithText("Submit review").performClick()
    compose.waitForIdle()
    assertEquals(listOf(4 to "  Nice  "), submissions)
  }

  @Test fun typingIndicatorRemovesTheLiveRegionWhenHidden() {
    var visible by mutableStateOf(false)
    screen { MoleculeTypingIndicator(visible, ariaLabel = "Ada is typing") }
    val dots = compose.onNodeWithContentDescription("Ada is typing")
    dots.assertDoesNotExist()
    visible = true
    dots.assertIsDisplayed()
    compose.mainClock.advanceTimeBy(600)
    dots.assertIsDisplayed()
    visible = false
    dots.assertDoesNotExist()
  }

  @Test fun surveyRequiresAResponseAndPreservesFalseAsAnAnswer() {
    var current by mutableStateOf<SurveyAnswer?>(null)
    var readOnly by mutableStateOf(false)
    val sent = mutableListOf<SurveyAnswer?>()
    val question = SurveyQuestion("q", "Ready?", QuestionType.BooleanChoice(), true, "Please choose", "More information")
    screen { MoleculeSurveyQuestion(question, current, { current = it }, readOnly) { sent.add(it) } }
    compose.onNodeWithText("Submit").performClick()
    compose.onNodeWithText("Check your answer").assertIsDisplayed()
    compose.onNodeWithText("False").performClick()
    compose.onNodeWithText("Check your answer").assertDoesNotExist()
    compose.onNodeWithText("Submit").performClick()
    assertEquals(listOf<SurveyAnswer?>(SurveyAnswer.Truth(false)), sent)
    readOnly = true
    compose.onNodeWithText("Submit").assertDoesNotExist()
    compose.onNodeWithText("True").assertIsNotEnabled()
  }

  @Test fun surveyChecksFileSizeBeforeAcceptingASelection() {
    var answer by mutableStateOf<SurveyAnswer?>(null)
    var size = 9L
    val upload =
      QuestionType.Upload(
        FilePickerProvider { listOf(PickedFile("item.png", size, "image/png") { ByteArray(size.toInt()) }) },
        FilePickerOptions("image/*", maxSize = 5),
      )
    val question = SurveyQuestion("file", "Attach", upload, true)
    screen { MoleculeSurveyQuestion(question, answer, { answer = it }) }
    compose.onNodeWithText("Choose files").performClick()
    compose.onNodeWithText("Check your answer").assertIsDisplayed()
    assertEquals(null, answer)
    size = 5
    compose.onNodeWithText("Choose files").performClick()
    compose.onNodeWithText("item.png").assertIsDisplayed()
    assertEquals(true, question.accepts(answer))
    compose.onNodeWithText("item.png").performClick()
    assertEquals(false, question.accepts(answer))
  }

  @Test fun listingKeepsItsActionIndependentOfTheJobLink() {
    val events = mutableListOf<String>()
    screen {
      MoleculeJobListingRow(
        "Designer",
        "Studio",
        "Berlin",
        "Full-time",
        "Negotiable",
        "Monday",
        { Text("Logo") },
        { TextButton({ events.add("save") }) { Text("Save") } },
        { Text("Hybrid") },
      ) { events.add("open") }
    }
    for (label in listOf(
      "Studio",
      "Berlin",
      "Full-time",
      "Negotiable",
      "Monday",
      "Logo",
      "Hybrid",
    )) {
      compose.onNodeWithText(label).assertIsDisplayed()
    }
    compose.onNodeWithText("Save").performClick()
    compose.onNodeWithText("Designer").performClick()
    assertEquals(listOf("save", "open"), events)
  }

  @Test fun noteSupportsPinChangesAndSeparateActions() {
    var pinned by mutableStateOf(false)
    var opened = false
    screen {
      MoleculeNoteCard("Body", "Draft", pinned = pinned, modifiedAt = "9am", actions = {
        TextButton({ pinned = !pinned }) { Text("Toggle") }
      }) { opened = true }
    }
    compose.onNodeWithText("Pinned").assertDoesNotExist()
    compose.onNodeWithText("Toggle").performClick()
    compose.onNodeWithText("Pinned").assertIsDisplayed()
    compose.onNodeWithText("9am").assertIsDisplayed()
    assertEquals(false, opened)
    compose.onNodeWithText("Body").performClick()
    assertEquals(true, opened)
  }

  @Test fun medicationRetainsZeroSupplyAndRefills() {
    var opened = false
    screen {
      MoleculeMedicationRow("Record", "Label", "Form", instructions = "Directions", prescriber = "Clinic", supplyDays = 0, refills = 0) {
        TextButton({ opened = true }) { Text("Details") }
      }
    }
    val labels = listOf("Record", "Label", "Form", "Directions", "Prescribed by Clinic", "0 day supply", "0 refills")
    for (label in labels)compose.onNodeWithText(label).assertIsDisplayed()
    compose.onNodeWithText("Details").performClick()
    assertEquals(true, opened)
  }

  @Test fun threadShowsCountsAndSeparatesVotingFromNavigation() {
    var custom by mutableStateOf(false)
    val events = mutableListOf<String>()
    screen {
      val vote: ContentSlot? =
        if (custom) {
          { TextButton({ events.add("vote") }) { Text("Vote") } }
        } else {
          null
        }
      MoleculeForumThreadRow("Topic", "Preview", -1, 0, 42, true, true, "Ada", "Yesterday", { Text("Tag") }, vote) { events.add("open") }
    }
    val labels = listOf("Pinned", "Locked", "Preview", "Ada", "Yesterday", "Tag", "-1 votes", "0 replies", "42 views")
    for (label in labels)compose.onNodeWithText(label).assertIsDisplayed()
    custom = true
    compose.onNodeWithText("-1 votes").assertDoesNotExist()
    compose.onNodeWithText("Vote").performClick()
    compose.onNodeWithText("Topic").performClick()
    assertEquals(listOf("vote", "open"), events)
  }

  @Test fun allProviderLogosHaveVisiblePathsAndMonochromeAlternatives() {
    val identities = runBlocking { oauthIdentities() }
    val expected = listOf("GitHub", "GitLab", "Google", "Twitter", "X", "Apple", "Facebook", "Microsoft", "LinkedIn", "Discord", "Slack")
    assertEquals(expected, identities.values.map { it.label })
    for ((id, identity) in identities) {
      assertEquals("oauthButtons.provider." + id, identity.key)
      check(identity.brand.isNotEmpty() && identity.mono.isNotEmpty())
      check(identity.mono.all { it.fill == null })
      for (layer in identity.brand + identity.mono) {
        check(!layer.path.getBounds().isEmpty)
        check(layer.opacity > 0f && layer.opacity <= 1f)
      }
    }
    assertEquals(4, identities.getValue("google").brand.size)
    screen {
      androidx.compose.foundation.layout.FlowRow {
        for (identity in identities.values) {
          MoleculeOAuthLogo(identity)
          MoleculeOAuthLogo(identity, mono = true, ariaLabel = identity.label + " mono")
        }
        MoleculeOAuthLogo(null) { Text("Missing") }
      }
    }
    for (name in expected) {
      compose.onNodeWithContentDescription(name).assertIsDisplayed()
      compose.onNodeWithContentDescription(name + " mono").assertIsDisplayed()
    }
    compose.onNodeWithText("Missing").assertIsDisplayed()
  }

  @Test fun oauthButtonsDedupeAndOnlyReportSuccessfulSelections() {
    val outcomes = mutableListOf<String>()
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeOAuthDivider("Alternative")
        MoleculeOAuthButtons(
          listOf("github", "github", "google", "custom"),
          onSelect = {
            if (it == "google")error("Declined")
          },
          onSuccess = { outcomes.add("ok " + it) },
          onFailure = { id, _ -> outcomes.add("error " + id) },
          layout = OAuthLayout.Grid,
          brandButtons = true,
          showLabels = true,
        )
      }
    }
    compose.waitUntil(10000) { compose.onAllNodesWithText("Continue with GitHub").fetchSemanticsNodes().isNotEmpty() }
    compose.onAllNodesWithText("Continue with GitHub").assertCountEquals(1)
    compose.onNodeWithText("Alternative").assertIsDisplayed()
    for (label in listOf("GitHub", "Google", "Custom")) {
      compose.onNodeWithContentDescription("Continue with " + label).performClick()
      compose.waitForIdle()
    }
    assertEquals(listOf("ok github", "error google", "ok custom"), outcomes)
  }

  @Test fun bundledIconsRenderAllPathsAndSupportReplacingTheSet() {
    val set = runBlocking { moleculeIcons() }
    assertEquals(88, set.entries.size)
    val registry = Registry()
    assertEquals(false, registry.hasIconSet())
    kotlin.test.assertFailsWith<IllegalStateException> { registry.getIconSet() }
    registry.setIconSet(set)
    check(registry.hasIconSet())
    kotlin.test.assertFailsWith<NoSuchElementException> { set.getIcon("missing") }
    for ((name, icon) in registry.getIconSet().entries) {
      check(icon.paths.isNotEmpty())
      check(icon.paths.all { !it.geometry().isEmpty }) { name }
      val encoded = set.getIconDataUrl(name, "#123456")
      check(encoded.startsWith("url(\"data:image/svg+xml,"))
      check("%23123456" in encoded)
      check("<" !in encoded)
    }
    val logo = set.getIcon("logo-mark")
    assertEquals(7, logo.paths.size)
    assertEquals(4, set.getIcon("google").paths.size)
    screen {
      androidx.compose.foundation.layout.FlowRow {
        for ((name, data)in set.entries)MoleculeIcon(data, label = name)
      }
    }
    for (name in set.entries.keys)compose.onNodeWithContentDescription(name).assertIsDisplayed()
    val replacement = IconSet(mapOf("custom" to logo))
    registry.setIconSet(replacement)
    assertEquals(logo, registry.getIconSet().getIcon("custom"))
    kotlin.test.assertFailsWith<NoSuchElementException> { registry.getIconSet().getIcon("logo-mark") }
  }

  @Test fun brandHeaderSupportsDefaultsAndCustomContent() {
    val logo = runBlocking { moleculeIcons() }.getIcon("logo-mark")
    var custom by mutableStateOf(false)
    screen {
      if (custom) {
        MoleculeAuthBrandHeader("Ignored", "Hidden", logo) { Text("My custom brand") }
      } else {
        MoleculeAuthBrandHeader("Reader", "Save your place", logo, round = false)
      }
    }
    compose.onNodeWithText("Reader").assertIsDisplayed()
    compose.onNodeWithText("Save your place").assertIsDisplayed()
    custom = true
    compose.onNodeWithText("My custom brand").assertIsDisplayed()
    compose.onNodeWithText("Ignored").assertDoesNotExist()
    compose.onNodeWithText("Hidden").assertDoesNotExist()
  }

  @Test fun switchingGlyphProvidersKeepsLabelsAccessibleAndUnknownIconsUseFallback() {
    val sets = runBlocking { SymbolFace.entries.map { it.load() } }
    var selected by mutableStateOf(sets.first())
    val registry = Registry()
    screen {
      androidx.compose.foundation.layout.Row {
        MoleculeGlyph(selected, "home", selected.face.name)
        MoleculeGlyph(selected, "unavailable", fallback = { Text("No glyph") })
      }
    }
    for (set in sets) {
      registry.setProvider(glyphKey, set)
      selected = registry.getProvider(glyphKey)
      compose.onNodeWithContentDescription(set.face.name).assertIsDisplayed()
      compose.onNodeWithText("No glyph").assertIsDisplayed()
    }
  }

  @Test fun secretRotationsMaskTheReplacementAndNeverExposeTheOldValue() {
    var item by mutableStateOf(SecretItem("Example", "alpha", daysUntilRotation = -1))
    var copied = ""
    val board =
      object : Clipboard {
        override suspend fun write(value: String) {
          copied = value
        }

        override suspend fun read() = copied
      }
    var deleted = false
    screen { MoleculeSecretRow(item, board, { item = SecretItem(it.key, "beta", daysUntilRotation = 0) }, { deleted = true }) }
    compose.onNodeWithText("alpha").assertDoesNotExist()
    compose.onNodeWithText("••••••••").assertIsDisplayed()
    compose.onNodeWithText("Expired").assertIsDisplayed()
    compose.onNodeWithText("Copy").performClick()
    compose.waitForIdle()
    assertEquals("alpha", copied)
    compose.onNodeWithText("Show").performClick()
    compose.onNodeWithText("alpha").assertIsDisplayed()
    compose.onNodeWithText("Rotate").performClick()
    compose.onNodeWithText("alpha").assertDoesNotExist()
    compose.onNodeWithText("beta").assertDoesNotExist()
    compose.onNodeWithText("Rotate in 0d").assertIsDisplayed()
    compose.onNodeWithText("Delete").performClick()
    assertEquals(true, deleted)
  }

  @Test fun sharedLinksExposeTheQrCodeAndNotifyProtectionChanges() {
    var enabled by mutableStateOf(false)
    var copied = ""
    val url = "https://example.org/"
    val board =
      object : Clipboard {
        override suspend fun write(value: String) {
          copied = value
        }

        override suspend fun read() = copied
      }
    screen { MoleculeShareLinkCard(url, board, "Share", "Details", true, passwordProtected = enabled) { enabled = it } }
    compose.onNodeWithContentDescription("QR code for " + url).assertIsDisplayed()
    compose.onNodeWithContentDescription("Password protect").performClick()
    assertEquals(true, enabled)
    compose.onNodeWithText("Copy").performClick()
    compose.waitForIdle()
    assertEquals(url, copied)
  }

  @Test fun settingsSidebarDrivesControlledSelectionAndSectionContent() {
    var selected by mutableStateOf("profile")
    val items = listOf(NavItem("profile", "Profile"), NavItem("display", "Display"))
    screen {
      MoleculeSettingsLayout({ MoleculeSettingsSidebar(items, selected, { selected = it }, { Text("Help") }) }, { Text("Account") }) {
        MoleculeSettingsSection("Options", "Details", { Text("Actions") }) { Text(selected) }
      }
    }
    compose.onNodeWithText("Profile").assertIsSelected()
    compose.onNodeWithText("Display").performClick().assertIsSelected()
    compose.onNodeWithText("profile").assertDoesNotExist()
    for (text in listOf("Account", "Options", "Details", "Actions", "display", "Help"))compose.onNodeWithText(text).assertIsDisplayed()
  }

  @Test fun shellConstrainsContentBetweenHeaderAndFooter() {
    screen { MoleculeShellLayout({ Text("Above") }, { Text("Below") }, 200.dp) { Text("Main") } }
    val top = compose.onNodeWithText("Above").fetchSemanticsNode().boundsInRoot
    val main = compose.onNodeWithText("Main").fetchSemanticsNode().boundsInRoot
    val footer = compose.onNodeWithText("Below").fetchSemanticsNode().boundsInRoot
    check(top.bottom <= main.top && main.bottom <= footer.top)
    check(main.left > 0)
  }

  @Test fun detailsStackOnSmallScreensAndMoveTheSidebarOnWideScreens() {
    var side by mutableStateOf(false)
    var width by mutableStateOf(280.dp)
    screen {
      androidx.compose.foundation.layout.Box(
        androidx.compose.ui.Modifier
          .size(width, 360.dp),
      ) {
        MoleculeDetailPageLayout({ Text("Crumbs") }, { Text("Tools") }, { Text("Aside") }, side, 100.dp) { Text("Article") }
      }
    }

    fun bounds(text: String) = compose.onNodeWithText(text).fetchSemanticsNode().boundsInRoot
    check(bounds("Crumbs").bottom <= bounds("Tools").top)
    check(bounds("Article").bottom <= bounds("Aside").top)
    width = 460.dp
    check(bounds("Article").right < bounds("Aside").left)
    side = true
    check(bounds("Aside").right < bounds("Article").left)
  }

  @Test fun topNavigationMatchesSegmentsCaseInsensitivelyAndSupportsLogoNavigation() {
    val items = listOf(NavItem("home", "Home", "/"), NavItem("team", "Team", "/team"))
    var path by mutableStateOf("/TEAM/inbox")
    screen { MoleculeTopNavLayout("Office", items, path, { path = it }, userMenu = { Text("User") }) { Text("Body") } }
    compose.onNodeWithText("Team").assertIsSelected()
    compose.onNodeWithText("Office").performClick()
    compose.onNodeWithText("Home").assertIsSelected()
    compose.onNodeWithText("Team").performClick()
    assertEquals("/team", path)
    check(!navItemActive("/teams", "/team"))
    check(!navItemActive("/team", "/"))
    check(navItemActive("/team/messages", "/team/"))
  }

  @Test fun sidebarMatchesLongestPathAndReturnsToTopOnRepeatedSelection() {
    val items = listOf(NavItem("a", "All", "/team"), NavItem("b", "Inbox", "/team/inbox"))
    val events = mutableListOf<String>()
    screen {
      MoleculeSidebarLayout("Team", items, "/team/inbox", {
        events.add(it)
      }, userMenu = { Text("User") }, themeToggle = { Text("Theme") }) { Text("Body") }
    }
    compose.onNodeWithText("Inbox").assertIsSelected().performClick()
    compose.onNodeWithText("All").performClick()
    for (label in listOf("User", "Body", "Theme"))compose.onNodeWithText(label).assertIsDisplayed()
    assertEquals(listOf("/team/inbox#top", "/team"), events)
  }

  @Test fun discountsShowOnlyForFiniteLowerPricesAndPermitCustomLabels() {
    var price by mutableStateOf(75.0)
    screen { MoleculeCurrencyDisplay(price, 100.0, locale = "en-US", savingsLabel = { saved, pct -> "Save $saved ($pct%)" }) }
    compose.onNodeWithText("$75.00").assertIsDisplayed()
    compose.onNodeWithText("$100.00").assertIsDisplayed()
    compose.onNodeWithText("Save 25.0 (25%)").assertIsDisplayed()
    compose.runOnIdle { price = 125.0 }
    compose.onNodeWithText("$100.00").assertDoesNotExist()
    compose.onNodeWithText("Save 25.0 (25%)").assertDoesNotExist()
  }

  @Test fun amountEditsSupportPastedCurrencyNegativesAndTypeChanges() {
    var amount by mutableStateOf<Double?>(null)
    var type by mutableStateOf(AmountType.Income)
    screen { MoleculeAmountInput(amount, { amount = it }, type, { type = it }, label = "Cost") }
    compose.onNodeWithText("Expense").performClick().assertIsSelected()
    compose.onNodeWithText("Cost").performTextReplacement("-$1,240.55")
    compose.runOnIdle {
      assertEquals(-1240.55, amount)
      assertEquals(AmountType.Expense, type)
    }
    compose.onNodeWithText("Cost").performTextReplacement("2.7.7")
    compose.runOnIdle { assertEquals(-1240.55, amount) }
    compose.onNodeWithText("Cost").performTextReplacement("-")
    compose.runOnIdle { assertEquals(null, amount) }
  }

  @Test fun priceBoundsSnapAndNeitherHandleCanCrossTheOther() {
    var selected by mutableStateOf(10.0..70.0)
    screen { MoleculePriceRangeSlider(0.0..100.0, selected, { selected = it }, step = 5.0, formatValue = { "USD $it" }) }
    compose.onNodeWithContentDescription("Minimum").performSemanticsAction(SemanticsActions.SetProgress) { it(43f) }
    compose.onNodeWithText("USD 45.0").assertIsDisplayed()
    compose.onNodeWithContentDescription("Maximum").performSemanticsAction(SemanticsActions.SetProgress) { it(5f) }
    compose.runOnIdle { assertEquals(45.0..45.0, selected) }
    compose.onNodeWithContentDescription("Minimum").performSemanticsAction(SemanticsActions.SetProgress) { it(90f) }
    compose.runOnIdle { assertEquals(45.0..45.0, selected) }
  }

  @Test fun stageActionsExposeCurrentProgressAndCallTheRightStep() {
    var index by mutableStateOf(1)
    screen { MoleculeStageTimeline(listOf(TimelineStage("init", "Draft", "May") { index = 0 }, TimelineStage("end", "Published")), index) }
    compose.onNodeWithText("May").assertIsDisplayed()
    compose.onNodeWithContentDescription("Stage 2 of 2: Published (current)").assertIsSelected()
    compose.onNodeWithContentDescription("Stage 1 of 2: Draft (completed)").performClick()
    compose.onNodeWithContentDescription("Stage 1 of 2: Draft (current)").assertIsSelected()
    compose.onNodeWithContentDescription("Stage 2 of 2: Published (upcoming)").assertExists()
  }

  @Test fun statusStepsSelectByKeyAndUnknownKeysMarkNothingReached() {
    var current by mutableStateOf("b")
    screen { MoleculeStatusTimeline(listOf(StatusStep("a", "Open"), StatusStep("b", "Closed")), current, "Issue progress") }
    compose.onNodeWithText("Closed").assertIsSelected()

    fun state(text: String) =
      compose.onNodeWithText(text).fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.StateDescription]
    assertEquals("completed", state("Open"))
    compose.runOnIdle { current = "missing" }
    assertEquals("upcoming", state("Open"))
    assertEquals("upcoming", state("Closed"))
  }

  @Test fun summaryDerivesWorstHealthAcrossGroupsAndRespectsOverride() {
    val groups =
      listOf(
        ServiceGroup("a", "Edge", listOf(MonitoredService("web", "Browser", ComponentHealth.Degraded))),
        ServiceGroup("b", "Processing", listOf(MonitoredService("jobs", "Queue", ComponentHealth.MajorOutage, "Investigating"))),
      )
    var override by mutableStateOf<ComponentHealth?>(null)
    screen { MoleculeStatusSummary(groups, override, header = { Text("Region") }, footer = { Text("History") }) }
    compose.onNodeWithText("Region").assertIsDisplayed()
    compose.onNodeWithText("Investigating").assertIsDisplayed()
    compose.onNodeWithText("History").assertIsDisplayed()
    compose.onAllNodesWithText("Major outage").assertCountEquals(2)
    compose.runOnIdle { override = ComponentHealth.Maintenance }
    compose.onAllNodesWithText("Major outage").assertCountEquals(1)
    compose.onNodeWithText("Under maintenance").assertIsDisplayed()
  }

  @Test fun shelfExposesNamesAndReturnsNullOnlyForOverflow() {
    val first = EarnedBadge("one", "Mentor", "Answered questions", "M")
    val badges = listOf(first, EarnedBadge("two", "Writer"), EarnedBadge("three", "Student"))
    val actions = mutableListOf<EarnedBadge?>()
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeReputationBadge(1500.0, full = true)
        MoleculeBadgeShelf(badges, limit = 1) { actions.add(it) }
      }
    }
    compose.onNodeWithContentDescription("1.5k reputation, Trusted").assertExists()
    compose.onNodeWithText("Reputation").assertIsDisplayed()
    compose.onNodeWithContentDescription("Mentor").performClick()
    compose.onNodeWithContentDescription("Writer").assertDoesNotExist()
    compose.onNodeWithContentDescription("Show 2 more badges").performClick()
    compose.runOnIdle { assertEquals(listOf(first, null), actions.toList()) }
  }

  @Test fun readingIndicatorTracksScrollableViewport() {
    val scroll = androidx.compose.foundation.ScrollState(0)
    screen {
      MoleculeReadingProgressBar(
        scroll,
        androidx.compose.ui.Modifier
          .height(100.dp),
        bottom = true,
      ) {
        androidx.compose.foundation.layout.Box(
          androidx.compose.ui.Modifier
            .verticalScroll(scroll),
        ) {
          androidx.compose.foundation.layout
            .Box(
              androidx.compose.ui.Modifier
                .height(300.dp)
                .size(100.dp),
            )
        }
      }
    }

    fun fraction() =
      compose
        .onNodeWithContentDescription(
          "Reading progress",
        ).fetchSemanticsNode()
        .config[androidx.compose.ui.semantics.SemanticsProperties.ProgressBarRangeInfo]
        .current
    assertEquals(0f, fraction())
    compose.runOnIdle { scroll.dispatchRawDelta(scroll.maxValue.toFloat()) }
    compose.waitForIdle()
    assertEquals(1f, fraction())
  }

  @Test fun authShellSharesOnlyTheSuppliedDraftAndRoutesBack() {
    val draft = AuthFormState()
    var path = ""
    screen {
      MoleculeAuthShell("Welcome", "Continue", draft, brand = { Text("Brand") }, footer = { Text("Terms") }, onBack = { path = it }) {
        val form = LocalAuthForm.current
        MoleculeInput("Contact", form.fields["email"].orEmpty()) { form.setField("email", it) }
      }
    }
    compose.onNodeWithText("Brand").assertIsDisplayed()
    compose.onNodeWithText("Terms").assertIsDisplayed()
    compose.onNodeWithText("Contact").performTextInput("user@example.test")
    compose.onNodeWithText("Back").performClick()
    compose.runOnIdle {
      assertEquals("user@example.test", draft.fields["email"])
      assertEquals("/", path)
    }
  }

  @Test fun signupModalBlocksUnsolvedCaptchaThenDeliversTheAuthenticatedAccount() {
    val calls = mutableListOf<String>()
    var solved by mutableStateOf(false)
    var open by mutableStateOf(true)
    val client =
      AuthClient(
        Transport { method, path, data, _ ->
          calls.add("$method $path")
          assertEquals("sam", data?.get("username")?.toString()?.trim('"'))
          Reply(Json.parseToJsonElement("""{"user":{"id":"ok","name":"Sam"}}""").jsonObject)
        },
        true,
      )
    screen {
      MoleculeAuthModal(open, client, {
        open = false
      }, AuthMode.Signup, onBeforeAuth = {
        calls.add("before")
      }, onAuthenticated = { calls.add(it.name) }, captcha = { Text("Challenge") }, captchaSolved = solved)
    }
    compose.onNodeWithText("Challenge").assertExists()
    compose.onNodeWithText("Sign up").assertIsNotEnabled()
    compose.onNodeWithText("Username").performTextInput(" sam ")
    compose.onNodeWithText("Email").performTextInput("sam@example.test")
    compose.onNodeWithText("Password").performTextInput("test entry")
    compose.runOnIdle {
      assertEquals(0, calls.size)
      solved = true
    }
    compose.onNodeWithText("Sign up").performClick()
    compose.waitUntil(5000) { !open }
    compose.runOnIdle { assertEquals(listOf("before", "POST users", "Sam"), calls.toList()) }
  }

  @Test fun navigationPreservesBadgesDisablesActionsAndDispatchesFooterLinks() {
    val items = listOf(NavItem("a", "Inbox", badge = { Text("3") }), NavItem("b", "Archive", disabled = true))
    var active by mutableStateOf("a")
    var route = ""
    var area by mutableStateOf(0)
    screen {
      when (area) {
        0 -> MoleculeTopNav(items, active, { active = it.id }, logo = { Text("Brand") }, right = { Text("Profile") })
        1 -> MoleculeBottomNav(items, active, { active = it.id })
        2 ->
          MoleculeSideNav(emptyList(), active, {
            active = it.id
          }, listOf(NavGroup("g", items, "Mail")), header = { Text("Top") }, footer = { Text("End") })
        else ->
          MoleculeShellFooter(
            listOf(FooterLink("Help", "/help"), FooterLink("Notes")),
            { route = it },
            copyright = { Text("Copyright") },
          )
      }
    }
    compose.onNodeWithText("Brand").assertIsDisplayed()
    compose.onNodeWithText("Profile").assertIsDisplayed()
    for (i in 0..2) {
      compose.runOnIdle {
        area = i
        active = ""
      }
      compose.onNodeWithText("Archive").assertIsNotEnabled()
      compose.onNodeWithText("3").assertExists()
      compose.onNodeWithText("Inbox").performClick().assertIsSelected()
    }
    compose.onNodeWithText("Mail").assertIsDisplayed()
    compose.onNodeWithText("End").assertIsDisplayed()
    compose.runOnIdle { area = 3 }
    compose.onNodeWithText("Notes").assertHasNoClickAction()
    compose.onNodeWithText("Help").performClick()
    compose.runOnIdle { assertEquals("/help", route) }
  }

  @Test fun pageChromeKeepsHeaderActionsAndHeroContentAccessible() {
    var clicks = 0
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculePageHeader("Projects", "Overview", breadcrumbs = {
          Text("Home")
        }, actions = { TextButton({ clicks++ }) { Text("New") } }, meta = { Text("Stats") }, emphasize = true)
        MoleculeHeroSection("Get started", "Setup", "Instructions", {
          TextButton({ clicks++ }) { Text("Go") }
        }, { Text("Later") }, { Text("Diagram") }, true)
      }
    }
    for (label in listOf(
      "Projects",
      "Overview",
      "Home",
      "Stats",
      "Get started",
      "Setup",
      "Instructions",
      "Later",
      "Diagram",
    )) {
      compose.onNodeWithText(label).assertIsDisplayed()
    }
    compose.onNodeWithText("New").performClick()
    compose.onNodeWithText("Go").performClick()
    compose.runOnIdle { assertEquals(2, clicks) }
  }

  @Test fun brandedHeaderSendsTheRightRouteAndPreservesActionSlots() {
    val routes = mutableListOf<String>()
    screen {
      MoleculeAppHeader("Studio", {
        routes.add(it)
      }, brandTo = "/start", logo = {
        Text("S")
      }, links = listOf(NavItem("a", "Work", "/work"), NavItem("b", "Archive", disabled = true)), userMenu = {
        Text("Me")
      }, themeToggle = { Text("Dark") }, extraActions = { Text("Save") })
    }
    for (label in listOf("S", "Me", "Dark", "Save"))compose.onNodeWithText(label).assertIsDisplayed()
    compose.onNodeWithText("Studio").performClick()
    compose.onNodeWithText("Work").performClick()
    compose.onNodeWithText("Archive").assertIsNotEnabled()
    compose.runOnIdle { assertEquals(listOf("/start", "/work"), routes.toList()) }
  }

  @Test fun footerLazyLoadsOnlyTheChosenDocumentAndOffersLanguageAndRouteNavigation() {
    var route by mutableStateOf(false)
    val links = mutableListOf<String>()
    val documents = mutableListOf<LegalDocument>()
    var language = ""
    screen {
      MoleculeAppFooter("Studio", "/about", {
        links.add(it)
      }, { language = it.code }, version = "2.1.0", routeLegal = route, termsTo = "/legal") {
        documents.add(it)
        "Terms body"
      }
    }
    compose.onNodeWithText("v2.1.0").assertIsDisplayed()
    compose.onNodeWithText("About Studio").performClick()
    compose.onNodeWithText("Terms of Service").performClick()
    compose.waitUntil(5000) { compose.onAllNodesWithText("Terms body").fetchSemanticsNodes().isNotEmpty() }
    compose.onNodeWithText("Close").performClick()
    compose.runOnIdle { route = true }
    compose.onNodeWithText("Terms of Service").performClick()
    compose.onNodeWithText("Privacy Policy").performClick()
    compose.onNodeWithText("Language").performClick()
    val first = runBlocking { languages().first() }
    compose.onNodeWithText(first.name).performClick()
    compose.runOnIdle {
      assertEquals(listOf("/about", "/legal", "/privacy"), links.toList())
      assertEquals(listOf(LegalDocument.Terms), documents.toList())
      assertEquals(first.code, language)
    }
  }

  @OptIn(kotlin.time.ExperimentalTime::class)
  @Test
  fun fileCardsExposeMetadataSelectionAndLongClickMenus() {
    val now = kotlin.time.Instant.parse("2026-01-03T00:00:00Z")
    val at = kotlin.time.Instant.parse("2026-01-02T00:00:00Z")
    val item = FileSummary("a", "Info.txt", 1536, FileKind.Document, at)
    var selected by mutableStateOf(false)
    var context = ""
    screen { MoleculeFileCard(item, selected, { selected = true }, { context = it.id }, false, { Text("Options") }, now) }
    compose.onNodeWithText("1.5 KB").assertIsDisplayed()
    compose.onNodeWithText("yesterday").assertIsDisplayed()
    compose.onNodeWithText("Info.txt").performClick().assertIsSelected()
    compose.onNodeWithText("Options").performSemanticsAction(SemanticsActions.OnLongClick)
    compose.runOnIdle { assertEquals("a", context) }
  }

  @Test fun pickerAndDragEventsShareRejectionAndDisabledRules() {
    val good = PickedFile("note.txt", 2, "text/plain") { byteArrayOf(1, 2) }
    val bad = good.copy(name = "bad.bin", type = "application/octet-stream")
    val accepted = mutableListOf<String>()
    val rejected = mutableListOf<String>()
    val drops = kotlinx.coroutines.flow.MutableSharedFlow<List<PickedFile>>(extraBufferCapacity = 1)
    var disabled by mutableStateOf(false)
    screen {
      MoleculeFileDropzone(
        FilePickerProvider {
          listOf(bad, good)
        },
        { files ->
          accepted.addAll(
            files.map {
              it.name
            },
          )
        },
        FilePickerOptions(".txt", multiple = true, maxSize = 3),
        { files ->
          rejected.addAll(
            files.map {
              it.name
            },
          )
        },
        disabled,
        drops,
      ) { Text("Choose") }
    }
    compose.onNodeWithText("Choose").performClick()
    compose.waitUntil(5000) { accepted.size == 1 }
    compose.runOnIdle { drops.tryEmit(listOf(good, bad.copy(name = "big.txt", size = 5))) }
    compose.waitUntil(5000) { accepted.size == 2 }
    compose.runOnIdle { disabled = true }
    compose.onNodeWithText("Choose").assertIsNotEnabled()
    compose.runOnIdle { drops.tryEmit(listOf(good)) }
    compose.waitForIdle()
    compose.runOnIdle {
      assertEquals(listOf("note.txt", "note.txt"), accepted.toList())
      assertEquals(listOf("bad.bin", "big.txt"), rejected.toList())
    }
  }

  @OptIn(kotlin.time.ExperimentalTime::class)
  @Test
  fun agendaOffersAccessibleMoveAndResizeAlongsideViewSwitching() {
    val start = kotlin.time.Instant.parse("2025-01-03T08:30:00Z")
    val event = ScheduledEvent("a", "Review", start, start + kotlin.time.Duration.parse("30m"))
    val agenda =
      Agenda(
        CalendarOptions(
          listOf(event),
          kotlinx.datetime.TimeZone.UTC,
          kotlinx.datetime.LocalDate(2025, 1, 3),
          CalendarView.Day,
          editable = true,
        ),
      )
    screen { MoleculeAgenda(agenda) }
    compose.onNodeWithText("Move 15 min later").performClick()
    compose.onNodeWithText("Extend by 15 min").performClick()
    compose.runOnIdle {
      assertEquals(start + kotlin.time.Duration.parse("15m"), agenda.events.single().start)
      assertEquals(start + kotlin.time.Duration.parse("60m"), agenda.events.single().end)
    }
    compose.onNodeWithText("Week").performClick().assertIsSelected()
    compose.runOnIdle { assertEquals(CalendarView.Week, agenda.view) }
  }

  @Test fun countdownUpdatesFromTheClockStopsAndReplacesTheExpiredSlot() {
    var now = 0L
    var target by mutableStateOf(5000L)
    screen { MoleculeCountdown(target, tickMs = 50, expired = { Text("Finished") }, clock = { now }) }
    compose.onNodeWithText("5s").assertIsDisplayed()
    compose.runOnIdle { now = 6000L }
    compose.waitUntil(5000) { compose.onAllNodesWithText("Finished").fetchSemanticsNodes().isNotEmpty() }
    compose.runOnIdle { target = 10000L }
    compose.onNodeWithText("4s").assertIsDisplayed()
  }

  @Test fun relativeLabelsUpdateWhenTheDateChanges() {
    var date by mutableStateOf(86400000L)
    screen { MoleculeRelativeTime(date, locale = "en-US", refreshMs = 0, clock = { 0L }) }
    compose.onNodeWithText("tomorrow").assertIsDisplayed()
    compose.runOnIdle { date = -86400000L }
    compose.onNodeWithText("yesterday").assertIsDisplayed()
  }

  @Test fun joinCodeNormalizesPasteAndCompletesAgainOnlyAfterEditing() {
    val completions = mutableListOf<String>()
    var disabled by mutableStateOf(false)
    screen { MoleculeJoinCode(length = 4, disabled = disabled, onComplete = { completions.add(it) }) }
    compose.onNodeWithContentDescription("Join code character 1").performTextReplacement(" a-9x!2_")
    compose.runOnIdle {
      assertEquals(listOf("A9X2"), completions.toList())
      disabled = true
    }
    compose.onNodeWithContentDescription("Join code character 4").assertIsNotEnabled()
    compose.runOnIdle { disabled = false }
    compose.onNodeWithContentDescription("Join code character 4").performTextReplacement("")
    compose.waitForIdle()
    compose.onNodeWithContentDescription("Join code character 4").performTextReplacement("2")
    compose.runOnIdle {
      assertEquals(listOf("A9X2", "A9X2"), completions.toList())
      assertEquals("12", sanitizeCode("1éa2", JoinAlphabet.Numeric))
      assertEquals("AZ", sanitizeCode("1éaZ2", JoinAlphabet.Letters))
    }
  }

  @Test fun avatarsExposeAltTextAndOverflowAndUserChipOpensProfile() {
    val people = listOf(AvatarPerson("Mia", "Owner"), AvatarPerson("Bo"), AvatarPerson("Ron"))
    var opened = false
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeAvatarStack(people, max = 1)
        MoleculeUserChip(people[1], onOpen = { opened = true }, subtitle = { Text("Engineer") }, trailing = { Text("Pro") })
      }
    }
    compose.onNodeWithContentDescription("Owner").assertExists()
    compose.onNodeWithContentDescription("+2 more").assertExists()
    compose.onNodeWithContentDescription("Ron").assertDoesNotExist()
    compose.onNodeWithText("Engineer").assertIsDisplayed()
    compose.onNodeWithText("Pro").assertIsDisplayed()
    compose.onNodeWithText("Bo").performClick()
    compose.runOnIdle { assertEquals(true, opened) }
  }

  @Test fun reactionTogglesAndQuickPicksUseSeparateCallbacks() {
    var toggle = ""
    var added = ""
    screen { MoleculeEmojiReactions(listOf(EmojiReaction("👍", 3, true)), { toggle = it }, listOf("🎉"), { added = it }) }
    compose.onNodeWithContentDescription("👍 3 reactions").assertIsSelected().performClick()
    compose.onNodeWithContentDescription("Add reaction").performClick()
    compose.onNodeWithText("🎉").performClick()
    compose.runOnIdle {
      assertEquals("👍", toggle)
      assertEquals("🎉", added)
    }
  }

  @Test fun inboxActionsDoNotOpenTheThreadAndUnreadClears() {
    var starred by mutableStateOf(false)
    var opened by mutableStateOf(false)
    var selected = false
    screen {
      MoleculeInboxRow(AvatarPerson("Jane"), "Plan", preview = {
        Text("Today")
      }, timestamp = { Text("4pm") }, unread = !opened, starred = starred, hasAttachment = true, selection = {
        androidx.compose.material3.TextButton({
          selected =
            true
        }) { Text("Select") }
      }, labels = { Text("Work") }, onOpen = { opened = true }, onToggleStar = { starred = it })
    }
    compose.onNodeWithText("Select").performClick()
    compose.onNodeWithContentDescription("Star").performClick()
    compose.onNodeWithContentDescription("Unstar").assertExists()
    compose.onNodeWithContentDescription("Unread").assertExists()
    compose.onNodeWithText("Has attachment").assertExists()
    compose.runOnIdle {
      assertEquals(true, selected)
      assertEquals(false, opened)
    }
    compose.onNodeWithText("Plan").performClick()
    compose.onNodeWithContentDescription("Unread").assertDoesNotExist()
    compose.runOnIdle { assertEquals(true, opened) }
  }

  @Test fun messagePreviewShowsFullCountAndActiveSelection() {
    var read by mutableStateOf(false)
    screen {
      MoleculeMessagePreview("Jane Doe", "Plan", "Now", if (read)0 else 132, Presence.Away, active = read, channelIcon = {
        Text("Team")
      }, onOpen = {
        read =
          true
      })
    }
    compose.onNodeWithContentDescription("132 unread").assertExists()
    compose.onNodeWithText("Team").assertExists()
    compose.onNodeWithText("Plan").performClick()
    compose.onNodeWithText("Jane Doe").assertIsSelected()
    compose.onNodeWithContentDescription("132 unread").assertDoesNotExist()
  }

  @Test fun notificationCenterRetriesKeepsRowsAndHidesEmptyActions() {
    var empty by mutableStateOf(false)
    val actions = mutableListOf<String>()
    val item =
      NotificationItem("n", { Text("Invite") }, { Text("New") }, { Text("Now") }, { Text("Group") }, onClick = { actions.add("open") })
    screen {
      MoleculeNotificationCenter(if (empty)emptyList() else listOf(item), onMarkAllRead = { actions.add("mark") }, onViewAll = {
        actions.add("all")
        empty =
          true
      }, lastError = Exception("internal"), onRetry = { actions.add("retry") })
    }
    compose.onNodeWithText("Could not load notifications.").assertIsDisplayed()
    compose.onNodeWithText("internal").assertDoesNotExist()
    compose.onNodeWithText("Retry").performClick()
    compose.onNodeWithText("Invite").performClick()
    compose.onNodeWithText("Mark all as read").performClick()
    compose.onNodeWithText("View all").performClick()
    compose.onNodeWithText("No notifications").assertIsDisplayed()
    compose.onNodeWithText("Mark all as read").assertDoesNotExist()
    compose.onNodeWithText("View all").assertDoesNotExist()
    compose.runOnIdle { assertEquals(listOf("retry", "open", "mark", "all"), actions) }
  }

  @Test fun logViewerTogglesIndependentlyAndMasksSecrets() {
    val row =
      LogRow(
        "x",
        "Now",
        LogSeverity.Fatal,
        "Failed",
        "Api",
        "123",
        kotlinx.serialization.json.Json
          .parseToJsonElement("""{"password":"private","id":9}"""),
      )
    val actions = mutableListOf<Pair<String, Boolean>>()
    screen {
      MoleculeLogViewer(
        listOf(
          row,
          row.copy(
            id = "y",
            level = LogSeverity.Trace,
            message = "Done",
            traceId = "456",
            data = kotlinx.serialization.json.JsonPrimitive("OK"),
          ),
        ),
      ) { id, open ->
        actions.add(id to open)
      }
    }
    compose.onNodeWithText("Trace 123").assertDoesNotExist()
    compose.onNodeWithText("Failed").performClick()
    compose.onNodeWithText("Done").performClick()
    compose.onNodeWithText("Trace 123").assertIsDisplayed()
    compose.onNodeWithText("[REDACTED]", substring = true).assertIsDisplayed()
    compose.onNodeWithText("private", substring = true).assertDoesNotExist()
    compose.onNodeWithText("Failed").performClick()
    compose.onNodeWithText("Trace 123").assertDoesNotExist()
    compose.onNodeWithText("Trace 456").assertIsDisplayed()
    compose.onNodeWithText("OK").assertIsDisplayed()
    compose.runOnIdle { assertEquals(listOf("x" to true, "y" to true, "x" to false), actions) }
  }

  @Test fun notificationsPagePaginatesFiltersNavigatesAndReconcilesUncertainWrites() {
    val requests = mutableListOf<String>()
    var href = ""
    val api =
      NotificationsApi(
        Transport { method, path, _, token ->
          check(token == "session")
          requests.add("$method $path")
          if (method == "POST")throw RequestFailure(503)
          val index = if ("offset=1" in path)2 else 1
          val status = "type=mention" in path
          val data =
            if (status) {
              """{"items":[],"total":0}"""
            } else {
              """{"items":[{"id":"note","title":"Alert $index","type":"system","body":"Hi","read":false,
 "createdAt":"2026-02-01T00:00:00Z","data":{"href":"/alerts/$index"}}],"total":2}"""
            }
          Reply(
            kotlinx.serialization.json.Json
              .parseToJsonElement(data) as kotlinx.serialization.json.JsonObject,
          )
        },
      ) { "session" }
    screen { MoleculeNotificationsPage(api, pageSize = 1) { href = it } }
    compose.onNodeWithText("Page 1 of 2").assertIsDisplayed()
    compose.onNodeWithText("Previous").assertIsNotEnabled()
    compose.onNodeWithText("Next").performClick()
    compose.onNodeWithText("Next").assertIsNotEnabled()
    compose.onNodeWithText("Alert 2").performClick()
    compose.onNodeWithText("Unread").performClick()
    compose.onNodeWithText("Page 1 of 2").assertIsDisplayed()
    compose.onNodeWithText("Mark 1 as read").performClick()
    compose.onNodeWithText("Alert 1").assertIsDisplayed()
    compose.onNodeWithText("Mentions").performClick().assertIsSelected()
    compose.onNodeWithText("You’re all caught up").assertIsDisplayed()
    compose.runOnIdle {
      assertEquals("/alerts/2", href)
      assertEquals(
        listOf(
          "GET notifications?limit=1&offset=0",
          "GET notifications?limit=1&offset=1",
          "GET notifications?limit=1&offset=0&read=false",
          "POST notifications/read-all",
          "GET notifications?limit=1&offset=0&read=false",
          "GET notifications?limit=1&offset=0&type=mention",
        ),
        requests,
      )
    }
  }

  @Test fun activityTimelinePreservesOrderAndWrapsRowsWithKindOverrides() {
    var target: String? = null
    val first =
      TimelineEventData("1", "invite", {
        Text("Invite")
      }, { Text("Joined") }, meta = { Text("Yesterday") }, href = "/member", footer = { Text("Details") })
    val second = TimelineEventData("2", "other", { Text("Second") })
    screen {
      MoleculeActivityTimeline(
        listOf(first, second),
        mapOf(
          "invite" to
            TimelineTone(icon = {
              Text("Member")
            }),
        ),
        TimelineTone(icon = { Text("Fallback") }),
        { event, content ->
          androidx.compose.material3.TextButton({
            target =
              event.href
          }) { content() }
        },
        header = { Text("History") },
        footer = { Text("End") },
      )
    }
    compose.onNodeWithText("Member").assertExists()
    compose.onNodeWithText("Fallback").assertExists()
    compose.onNodeWithText("Yesterday").assertExists()
    compose.onNodeWithText("Details").assertExists()
    val positions =
      listOf("History", "Invite", "Second", "End").map {
        compose
          .onNodeWithText(it)
          .fetchSemanticsNode()
          .boundsInRoot.top
      }
    kotlin.test.assertTrue(positions.zipWithNext().all { it.first < it.second })
    compose.onNodeWithText("Invite").performClick()
    compose.runOnIdle { assertEquals("/member", target) }
  }

  @Test fun shareLinksOpenEncodedTargetsAndCopyOnlyTheOriginal() {
    val opened = mutableListOf<String>()
    val clipboard =
      object : Clipboard {
        var value = ""

        override suspend fun write(value: String) {
          this.value = value
        }

        override suspend fun read() = value
      }
    screen { MoleculeSocialShareButtons("https://example.test/a?b=1", clipboard, "A + B") { opened.add(it) } }
    compose.onNodeWithContentDescription("LinkedIn").performClick()
    compose.onNodeWithContentDescription("Copy").performClick()
    compose.onNodeWithText("Copied!").assertIsDisplayed()
    compose.runOnIdle {
      assertEquals(listOf("https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fexample.test%2Fa%3Fb%3D1"), opened)
      assertEquals("https://example.test/a?b=1", clipboard.value)
    }
  }

  @Test fun floatingActionsKeepIndependentLabelsNotificationsAndNavigation() {
    var route = ""
    var help = false
    screen {
      androidx.compose.foundation.layout.Box(
        androidx.compose.ui.Modifier
          .fillMaxSize(),
      ) {
        MoleculeFloatingActionButton("Create", { Text("+") }, { route = "/create" }, position = androidx.compose.ui.Alignment.TopStart)
        MoleculeHelpButton(onClick = { help = true }, hasNotification = true)
      }
    }
    compose.onNodeWithContentDescription("Unread").assertExists()
    compose.onNodeWithContentDescription("Help").performClick()
    compose.runOnIdle {
      assertEquals(true, help)
      assertEquals("", route)
    }
    compose.onNodeWithContentDescription("Create").performClick()
    compose.runOnIdle { assertEquals("/create", route) }
  }

  @Test fun swatchesReportValuesAndExposeControlledSelectionAndPreview() {
    var color by mutableStateOf("a")
    screen {
      val scheme = androidx.compose.material3.MaterialTheme.colorScheme
      MoleculeColorSwatchPicker(listOf(ColorSwatch("a", scheme.secondary, "Shade A"), ColorSwatch("b", scheme.primary, "Shade B")), color, {
        color = it
      }, preview = { Text("Preview $color") }, label = "Choose")
    }
    compose.onNodeWithContentDescription("Shade A").assertIsSelected()
    compose.onNodeWithContentDescription("Shade B").performClick().assertIsSelected()
    compose.onNodeWithText("Preview b").assertIsDisplayed()
  }

  @Test fun heroMetricLoadingAndRightSlotPrecedenceFollowTheRecord() {
    var loading by mutableStateOf(true)
    screen {
      MoleculeHeroMetricCard("Active", "180", unit = {
        Text("users")
      }, trend = HeroMetricTrend(Trend.Up, "4%"), subtitle = {
        Text("Today")
      }, progressRing = { Text("Ring") }, icon = { Text("Icon") }, loading = loading, onClick = {
        loading =
          false
      })
    }
    compose.onNodeWithText("180").assertDoesNotExist()
    compose.onNodeWithText("Icon").assertDoesNotExist()
    compose.onNodeWithText("Ring").assertIsDisplayed()
    compose.onNodeWithText("Loading metric…").performClick()
    compose.onNodeWithText("180").assertIsDisplayed()
    compose.onNodeWithText("users").assertIsDisplayed()
    compose.onNodeWithText("▲ 4%").assertIsDisplayed()
    compose.onNodeWithText("Today").assertIsDisplayed()
  }

  @Test fun tickerFormatsPercentInLocaleAndOmitsInvalidValues() {
    var value by mutableStateOf(-1.25)
    screen {
      MoleculeTickerRow("ACME", "52", changePct = value, locale = "de-DE", sparkline = { Text("Plot") }, onClick = { value = Double.NaN })
    }
    compose.onNodeWithText("-1,25", substring = true).assertIsDisplayed()
    compose.onNodeWithContentDescription("Down").assertExists()
    compose.onNodeWithText("Plot").assertIsDisplayed()
    compose.onNodeWithText("ACME").performClick()
    compose.onNodeWithContentDescription("Down").assertDoesNotExist()
    compose.onNodeWithText("NaN", substring = true).assertDoesNotExist()
  }

  @Test fun compactContactHidesMethodsAndRowActionsRemainIndependent() {
    val links = mutableListOf<String>()
    var compact by mutableStateOf(false)
    val contact =
      ContactFields(AvatarPerson("Nina"), "name@example.test", "555", role = {
        Text("Engineer")
      }, company = { Text("Studio") }, address = { Text("City") })
    screen {
      MoleculeContactDisplay(contact, layout = if (compact)ContactLayout.Compact else ContactLayout.Row, onClick = {
        compact = true
      }) { links.add(it) }
    }
    compose.onNodeWithText("name@example.test").performClick()
    compose.onNodeWithText("555").performClick()
    compose.onNodeWithText("City").assertExists()
    compose.onNodeWithText("Nina").performClick()
    compose.onNodeWithText("name@example.test").assertDoesNotExist()
    compose.onNodeWithText("City").assertDoesNotExist()
    compose.onNodeWithText("Studio").assertExists()
    compose.onNodeWithText("Engineer").assertExists()
    compose.runOnIdle { assertEquals(listOf("mailto:name@example.test", "tel:555"), links) }
  }

  @Test fun authorLinksUseExactHandlesAndFollowIsControlled() {
    val links = mutableListOf<String>()
    var following by mutableStateOf(false)
    val author =
      AuthorBio(
        "1",
        AvatarPerson("Ana"),
        "Bio",
        "/profile",
        mapOf(AuthorSocial.Mastodon to "@ana@host.test", AuthorSocial.GitHub to "@ana"),
      )
    screen { MoleculeAuthorBioCard(author, following = following, onFollow = { following = it }) { links.add(it) } }
    compose.onNodeWithText("Ana").performClick()
    compose.onNodeWithContentDescription("Ana on Mastodon").performClick()
    compose.onNodeWithContentDescription("Ana on GitHub").performClick()
    compose.onNodeWithText("Follow").performClick()
    compose.onNodeWithText("Following").assertIsSelected()
    compose.runOnIdle {
      assertEquals(listOf("/profile", "https://host.test/@ana", "https://github.com/ana"), links)
      assertEquals("https://example.test", AuthorSocial.Website.resolve("//example.test"))
      assertEquals("http://site.test/user", AuthorSocial.LinkedIn.resolve(" http://site.test/user "))
    }
  }

  @Test fun relatedRowsKeepTheOriginalIndexAndOfferEmptyNavigation() {
    var selected = ""
    var items by mutableStateOf(listOf("A", "B"))
    screen {
      MoleculeRelatedItemsCard("Links", items, onItemClick = {
        item,
        index,
        ->
        selected = "$item$index"
      }, emptyState = { Text("Empty") }, viewAll = {
        items =
          emptyList()
      }) { value, _ -> Text(value) }
    }
    compose.onNodeWithText("B").performClick()
    compose.onNodeWithText("View all").performClick()
    compose.onNodeWithText("Empty").assertIsDisplayed()
    compose.onNodeWithText("A").assertDoesNotExist()
    compose.runOnIdle { assertEquals("B1", selected) }
  }

  @Test fun vendorShowsReviewCountAndIndependentActions() {
    val events = mutableListOf<String>()
    screen {
      MoleculeVendorCard(AvatarPerson("Studio"), rating = 4.66, reviewCount = 7, memberSince = {
        Text("2024")
      }, badges = {
        Text("Pro")
      }, actions = { androidx.compose.material3.TextButton({ events.add("save") }) { Text("Save") } }, onClick = { events.add("open") })
    }
    compose.onNodeWithContentDescription("Rated 4.7 out of 5").assertExists()
    compose.onNodeWithText("(7)").assertExists()
    compose.onNodeWithText("Save").performClick()
    compose.onNodeWithText("Pro").performClick()
    compose.runOnIdle { assertEquals(listOf("save", "open"), events) }
  }

  @Test fun integrationActionsLockDuringConnection() {
    var pending by mutableStateOf(false)
    screen {
      MoleculeIntegrationCard(
        "Calendar",
        status = if (pending)IntegrationStatus.Pending else IntegrationStatus.Disconnected,
        action =
          IntegrationAction("Connect", loading = pending) {
            pending =
              true
          },
      )
    }
    compose.onNodeWithText("Not connected").assertIsDisplayed()
    compose.onNodeWithText("Connect").performClick()
    compose.onNodeWithText("Connecting…").assertIsDisplayed()
    compose.onNodeWithContentDescription("Connect").assertIsNotEnabled()
  }

  @Test fun reorderableRowsMoveByPointerAndAccessibleActionsWithEdgeGuards() {
    var rows by mutableStateOf(listOf("Alpha", "Beta", "Gamma").map { ReorderableItem(it, it) })
    val registry = registry(MemoryStorage(), Transport { _, _, _, _ -> error("unexpected") }, false)
    screen { MoleculeReorderableList(rows, { rows = it }, provider = registry.getProvider(dragDropKey)) { row, _ -> Text(row.data) } }
    compose.onNodeWithContentDescription("Move up, Item 1 of 3").assertIsNotEnabled()
    compose.onNodeWithContentDescription("Move down, Item 3 of 3").assertIsNotEnabled()
    val handles = compose.onAllNodesWithContentDescription("Drag to reorder")
    val first = handles[0].fetchSemanticsNode().boundsInRoot.center
    val last = handles[2].fetchSemanticsNode().boundsInRoot.center
    handles[0].performTouchInput { swipe(center, center + (last - first), durationMillis = 400) }
    compose.runOnIdle { assertEquals(listOf("Beta", "Gamma", "Alpha"), rows.map { it.id }) }
    compose.onNodeWithContentDescription("Move up, Item 3 of 3").performClick()
    compose.runOnIdle { assertEquals(listOf("Beta", "Alpha", "Gamma"), rows.map { it.id }) }
  }

  @Test fun safeLinkOnlyAddsTopForTheCurrentPath() {
    val visits = mutableListOf<String>()
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeSafeLink("/account", "/account/", { visits.add(it) }) { Text("Back to top") }
        MoleculeSafeLink("/account", "/account?tab=profile", { visits.add(it) }) { Text("Profile tab") }
      }
    }
    compose.onNodeWithText("Back to top").performClick()
    compose.onNodeWithText("Profile tab").performClick()
    compose.runOnIdle { assertEquals(listOf("/account#top", "/account?tab=profile"), visits) }
    assertEquals("#top", safeLinkTarget("/", "/"))
    assertEquals("/settings#top", safeLinkTarget("/settings", "/settings"))
    assertEquals("/abc", safeLinkTarget("/abc/", "/abc"))
  }

  @Test fun stickyDetailHeaderKeepsActionsAndMetadataOnScroll() {
    var clicked = false
    screen {
      MoleculeDetailList("header", header = {
        MoleculeDetailHeader("Course", subtitle = {
          Text("June")
        }, leading = {
          Text("Lead")
        }, status = {
          Text("Active")
        }, actions = {
          TextButton(
            { clicked = true },
          ) { Text("Join now") }
        }, meta = { Text("Unit 2") }, search = { Text("Search courses") })
      }) {
        items(120) { Text("Unit number " + it) }
      }
    }
    compose.onNodeWithText("Unit number 0").assertExists()
    compose.onNodeWithText("Course").assertIsDisplayed()
    compose
      .onNode(
        androidx.compose.ui.test
          .hasScrollToIndexAction(),
      ).performScrollToIndex(80)
    compose.onNodeWithText("Unit number 80").assertExists()
    listOf("Course", "June", "Lead", "Active", "Unit 2", "Search courses").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
    compose.onNodeWithText("Join now").performClick()
    compose.runOnIdle { kotlin.test.assertTrue(clicked) }
  }

  @Test fun listRowKeepsToggleActionsAndDisabledOpenIndependent() {
    val calls = mutableListOf<String>()
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeListItemRow("Report", subtitle = {
          Text("Summary")
        }, metadata = {
          Text("Today")
        }, actions = {
          TextButton({
            calls.add("archive")
          }) {
            Text("Archive")
          }
        }, toggle = { TextButton({ calls.add("star") }) { Text("Star") } }, isSelected = true, onClick = { calls.add("open") })
        MoleculeListItemRow("Private", compact = true, isDisabled = true, onClick = { calls.add("forbidden") })
      }
    }
    compose.onNodeWithText("Report").assertIsSelected()
    compose.onNodeWithText("Archive").performClick()
    compose.onNodeWithText("Star").performClick()
    compose.onNodeWithText("Report").performClick()
    compose.onNodeWithText("Private").assertIsNotEnabled().performClick()
    compose.runOnIdle { assertEquals(listOf("archive", "star", "open"), calls) }
  }

  @Test fun appointmentGridReportsOriginalSlotAndBlocksUnavailableTimes() {
    val slots =
      listOf(
        AppointmentSlot("first", "8 am"),
        AppointmentSlot("next", "9 am", {
          Text("Online")
        }),
        AppointmentSlot("closed", "10 am", disabled = true),
      )
    var picked by mutableStateOf(slots.first())
    screen { MoleculeTimeSlotPicker(slots, picked.id, { picked = it }, columns = 2, title = "Morning") }
    compose.onNodeWithText("8 am").assertIsSelected()
    compose.onNodeWithText("9 am").performClick()
    compose.onNodeWithText("Online").assertIsSelected()
    compose.onNodeWithText("10 am").assertIsNotEnabled().performClick()
    compose.runOnIdle { kotlin.test.assertTrue(slots[1] === picked) }
  }

  @Test fun kpiGridUsesAbsoluteTrendWithExplicitOverrideAndKeepsActions() {
    var reports = 0
    screen {
      MoleculeKpiCardGrid(
        listOf(
          {
            MoleculeKpiCard("Sales", "50", subtitle = {
              Text("Last month")
            }, icon = {
              Text("S")
            }, upperLabel = true, emphasizeValue = true, accent = AccentSide.Top, trend = {
              MoleculeTrendChip(-12.0)
            }, action = { TextButton({ reports++ }) { Text("Report") } })
          },
          { MoleculeKpiCard("Cost", "51", accent = AccentSide.Left, trend = { MoleculeTrendChip(-9.5, Trend.Up, suffix = "pp") }) },
          { MoleculeKpiCard("Visits", "52", trend = { MoleculeTrendChip(0.0) }) },
        ),
        columns = 2,
      )
    }
    for (label in listOf("SALES", "50", "Last month", "▼ 12%", "▲ 9.5pp", "– 0%")) compose.onNodeWithText(label).assertExists()
    compose.onNodeWithText("Report").performClick()
    compose.runOnIdle { assertEquals(1, reports) }
  }

  @Test fun participantPrioritizesVideoAndLabelsSpeakingLocalMutedHands() {
    screen {
      MoleculeParticipantTile("Rey", video = {
        Text("Live feed")
      }, avatar = { Text("Profile image") }, audioEnabled = false, handRaised = true, speaking = true, isLocal = true)
    }
    for (label in listOf("Rey (you)", "Muted", "Hand raised", "Speaking", "Live feed")) compose.onNodeWithText(label).assertExists()
    compose.onNodeWithText("Profile image").assertDoesNotExist()
  }

  @Test fun callControlsReflectHostStateAndReportEveryAction() {
    var mic by mutableStateOf(true)
    var camera by mutableStateOf(true)
    var share by mutableStateOf(false)
    var ended = false
    screen {
      MoleculeVideoCallControls(mic, {
        mic = !mic
      }, camera, { camera = !camera }, { ended = true }, share, { share = !share }, { Text("Captions") })
    }
    for (label in listOf("Mute", "Stop video", "Share screen")) compose.onNodeWithText(label).performClick()
    for (label in listOf("Unmute", "Start video", "Stop sharing")) compose.onNodeWithText(label).assertIsSelected()
    compose.onNodeWithText("Captions").assertExists()
    compose.onNodeWithText("Leave").performClick()
    compose.runOnIdle { kotlin.test.assertTrue(ended && share && !camera && !mic) }
  }

  @Test fun wikiMetadataAndActionsPreserveCallerOrder() {
    val actions = mutableListOf<String>()
    screen {
      MoleculeWikiPageHeader("Glossary", {
        Text("Docs")
      }, "v2", "May", "Pat", { Text("Guide") }, { actions.add("edit") }, { actions.add("history") }, { Text("Export") })
    }
    for (label in listOf("Glossary", "Docs", "v2", "Updated May", "Pat", "Guide", "Export")) compose.onNodeWithText(label).assertExists()
    compose.onNodeWithText("History").performClick()
    compose.onNodeWithText("Edit").performClick()
    compose.runOnIdle { assertEquals(listOf("history", "edit"), actions) }
  }

  @Test fun newsletterRequiresEmailRetriesAfterFailureAndReplacesTheFormOnSuccess() {
    val attempts = mutableListOf<String>()
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    screen {
      MoleculeNewsletterSignup({
        attempts.add(it)
        if (attempts.size == 1) error("Retry later")
        gate.await()
      }, successContent = { Text("Subscribed") }, inline = false)
    }
    compose.onNodeWithText("Subscribe").performClick()
    compose.onNodeWithText("Enter a valid email address").assertExists()
    compose.onNodeWithText("Email").performTextReplacement("reader@example.org")
    compose.onNodeWithText("Subscribe").performClick()
    compose.onNodeWithText("Retry later").assertExists()
    compose.onNodeWithText("Subscribe").performClick()
    compose.onNodeWithText("Subscribing…").assertIsNotEnabled()
    gate.complete(Unit)
    compose.onNodeWithText("Subscribed").assertExists()
    compose.onNodeWithText("Email").assertDoesNotExist()
    compose.runOnIdle { assertEquals(List(2) { "reader@example.org" }, attempts) }
  }

  @Test fun conversationRendersSeparatorsAndKeepsAttachmentReactionAndThreadCallbacksIndependent() {
    val calls = mutableListOf<String>()
    val message =
      ChatMessage(
        "id",
        "self",
        AvatarPerson("Max"),
        { Text("The agenda") },
        { Text("10 am") },
        attachments = {
          MoleculeMessageAttachments(
            listOf(
              MessageAttachment("f", "notes.txt", "90 B", action = {
                TextButton({ calls.add("save") }) { Text("Download") }
              }),
            ),
          )
        },
        reactions = { MoleculeMessageReactions(listOf(MessageReaction("A", 3, true)), { calls.add(it) }, { calls.add("add") }) },
        thread = { MoleculeThreadIndicator(1, { Text("Yesterday") }) { calls.add("thread") } },
      )
    var rows by mutableStateOf(emptyList<ChatMessage>())
    screen {
      MoleculeMessageList(rows, "self", { item, index -> Text(item.id + "-" + index) }, { Text("No messages") })
    }
    compose.onNodeWithText("No messages").assertExists()
    compose.runOnIdle { rows = listOf(message) }
    for (label in listOf(
      "id-0",
      "Max",
      "The agenda",
      "10 am",
      "notes.txt",
      "90 B",
      "Yesterday",
    )) {
      compose.onNodeWithText(label).assertExists()
    }
    compose.onNodeWithText("Download").performClick()
    compose.onNodeWithText("A 3").assertIsSelected().performClick()
    compose.onNodeWithText("Add reaction").performClick()
    compose.onNodeWithText("1 reply").performClick()
    compose.runOnIdle { assertEquals(listOf("save", "A", "add", "thread"), calls) }
  }

  @OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)
  @Test
  fun messageComposerTrimsClearsAndHonorsKeyboardAndDisabledStates() {
    val sent = mutableListOf<String>()
    var disabled by mutableStateOf(false)
    screen { MoleculeMessageComposer({ sent.add(it) }, placeholder = "Compose message", disabled = disabled) }
    val field = compose.onNodeWithText("Compose message")
    field.performClick()
    field.performTextReplacement("   ")
    compose.onNodeWithText("Send").assertIsNotEnabled()
    field.performTextReplacement("  first   ")
    field.performKeyInput {
      keyDown(androidx.compose.ui.input.key.Key.CtrlLeft)
      pressKey(androidx.compose.ui.input.key.Key.Enter)
      keyUp(androidx.compose.ui.input.key.Key.CtrlLeft)
    }
    compose.onNodeWithText("Send").assertIsNotEnabled()
    field.performTextReplacement("next ")
    compose.onNodeWithText("Send").performClick()
    compose.runOnIdle { disabled = true }
    field.assertIsNotEnabled()
    compose.runOnIdle { assertEquals(listOf("first", "next"), sent) }
  }

  @Test fun oauthSignInHidesEmptyRowsAndClearsTheAlertAfterRecovery() {
    var providers by mutableStateOf(emptyList<String>())
    val outcomes = mutableListOf<String>()
    screen {
      MoleculeOAuthSignIn(
        providers,
        authenticate = { if (it == "google") error("private transport diagnostic") },
        onSuccess = { outcomes.add("success") },
        onError = { outcomes.add(it) },
        mono = true,
        showLabels = true,
        dividerKey = "custom.divider",
        dividerDefault = "Alternative sign in",
        describeError = { "Provider declined" },
      )
    }
    compose.onNodeWithText("Alternative sign in").assertDoesNotExist()
    compose.runOnIdle { providers = listOf("google", "github") }
    compose.waitUntil(10000) { compose.onAllNodesWithText("Continue with Google").fetchSemanticsNodes().isNotEmpty() }
    compose.onNodeWithText("Alternative sign in").assertIsDisplayed()
    compose.onNodeWithText("Continue with Google").performClick()
    compose.onNodeWithText("Provider declined").assertIsDisplayed()
    compose.onNodeWithText("private transport diagnostic").assertDoesNotExist()
    compose.onNodeWithText("Continue with GitHub").performClick()
    compose.onNodeWithText("Provider declined").assertDoesNotExist()
    compose.runOnIdle { assertEquals(listOf("Provider declined", "success"), outcomes) }
  }

  @OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)
  @Test
  fun autocompleteWrapsKeyboardSelectionAndDismissesWithoutChangingTheQuery() {
    val first = SuggestionItem("one", "Orange", 1)
    val last = SuggestionItem("two", "Pear", 2) { Text("Fresh") }
    val picked = mutableListOf<SuggestionItem<Int>>()
    var query by mutableStateOf("fruit")
    screen {
      MoleculeSearchAutocomplete(query, { query = it }, { picked.add(it) }, suggestions = listOf(first, last), ariaLabel = "Find fruit")
    }
    val field = compose.onNodeWithText("Find fruit")
    field.performClick()
    field.performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionUp) }
    compose.onNodeWithText("Pear").assertIsSelected()
    field.performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionDown) }
    compose.onNodeWithText("Orange").assertIsSelected()
    field.performKeyInput { pressKey(androidx.compose.ui.input.key.Key.Enter) }
    compose.onNodeWithText("Pear").assertDoesNotExist()
    field.performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionDown) }
    compose.onNodeWithText("Fresh").assertExists()
    field.performKeyInput { pressKey(androidx.compose.ui.input.key.Key.Escape) }
    compose.onNodeWithText("Pear").assertDoesNotExist()
    compose.runOnIdle {
      assertEquals("fruit", query)
      assertEquals(listOf(first), picked)
    }
  }

  @Test fun autocompleteDebouncesAndDiscardsAnObsoleteRequest() {
    var query by mutableStateOf("")
    val requests = mutableListOf<String>()
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    var picked = ""
    screen {
      MoleculeSearchAutocomplete<String>(query, { query = it }, { picked = it.data }, onSearch = { term ->
        requests.add(term)
        if (term == "old") gate.await()
        listOf(SuggestionItem(term, term.uppercase(), term))
      }, minChars = 2, debounceMs = 50, ariaLabel = "Lookup")
    }
    val field = compose.onNodeWithText("Lookup")
    field.performClick()
    field.performTextReplacement("o")
    compose.mainClock.advanceTimeBy(100)
    compose.runOnIdle { assertEquals(emptyList(), requests) }
    field.performTextReplacement("old")
    compose.mainClock.advanceTimeBy(150)
    field.performTextReplacement("new")
    compose.mainClock.advanceTimeBy(150)
    gate.complete(Unit)
    compose.onNodeWithText("OLD").assertDoesNotExist()
    compose.onNodeWithText("NEW").performClick()
    compose.runOnIdle {
      assertEquals(listOf("old", "new"), requests)
      assertEquals("new", picked)
    }
  }

  @Test fun filtersMergeFieldChangesWithoutDiscardingTheOtherRangeBoundary() {
    val fields =
      listOf(
        FilterField("title", "Title", FilterKind.Text),
        FilterField("type", "Type", FilterKind.Select, listOf(FilterOption("task", "Task"))),
        FilterField("tags", "Tags", FilterKind.Multi, listOf(FilterOption("todo", "Todo"))),
        FilterField("date", "Date", FilterKind.DateRange),
      )
    var values by mutableStateOf(emptyMap<String, FilterValue>())
    screen {
      MoleculeFilterBar(fields, values, { values = it }, { values = emptyMap() }, showLabels = true)
    }
    compose.onNodeWithContentDescription("Title").performTextReplacement("Roadmap")
    compose.onAllNodesWithText("Type")[1].performClick()
    compose.onNodeWithText("Task").performClick()
    val tags = compose.onNodeWithContentDescription("Tags")
    tags.performClick()
    tags.performTextInput("a")
    tags.performTextInput(",")
    tags.performTextInput("b")
    compose.runOnIdle { assertEquals(FilterValue.Multiple(listOf("a", "b")), values["tags"]) }
    tags.performTextReplacement(" a, , b ")
    compose.onNodeWithText("Todo").performClick()
    compose.onNodeWithText("Date to").performTextReplacement("2028-05-06")
    compose.onNodeWithText("Date from").performTextReplacement("2028-04-04")
    compose.runOnIdle {
      assertEquals(FilterValue.Single("Roadmap"), values["title"])
      assertEquals(FilterValue.Single("task"), values["type"])
      assertEquals(FilterValue.Multiple(listOf("a", "b", "todo")), values["tags"])
      assertEquals(FilterValue.Dates("2028-04-04", "2028-05-06"), values["date"])
    }
    compose.onNodeWithText("Clear filters").performClick()
    compose.runOnIdle { kotlin.test.assertTrue(values.isEmpty()) }
  }

  @Test fun facetedControlsExposeCurrentSegmentAndOpenTheFilterPanel() {
    var current by mutableStateOf(1)
    var chosen = false
    screen {
      MoleculeFacetedSearchBar {
        MoleculeSegmentedControl(listOf(FilterOption(1, "Open"), FilterOption(2, "Closed")), current) { current = it }
        MoleculeFilterPill("Region", alignEnd = true) { TextButton({ chosen = true }) { Text("West") } }
      }
    }
    compose.onNodeWithText("Open").assertIsSelected()
    compose.onNodeWithText("Closed").performClick().assertIsSelected()
    compose.onNodeWithText("West").assertDoesNotExist()
    compose.onNodeWithText("Region").performClick()
    compose.onNodeWithText("West").performClick()
    compose.runOnIdle { kotlin.test.assertTrue(chosen && current == 2) }
  }

  @Test fun gradebookReportsTheExactCellAndDisplaysWeightedResultsAndTrend() {
    val grade = Grade("math", "Geometry", 24.0, "A", 25.0, 0.3, 1.125, "Oct 1")
    var clicked: Pair<Grade, GradeColumn>? = null
    var grades by mutableStateOf(emptyList<Grade>())
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeGpaCard(3.8, GpaScale.Four, trend = Trend.Up) { Text("Spring") }
        MoleculeGradebook(grades, GpaScale.Four) { row, cell -> clicked = row to cell }
      }
    }
    compose.onNodeWithText("No grades yet.").assertExists()
    compose.runOnIdle { grades = listOf(grade) }
    for (label in listOf("3.80", "out of 4.00", "Spring", "24 / 25", "30%", "1.13", "Oct 1")) compose.onNodeWithText(label).assertExists()
    compose.onNodeWithText("Geometry").performClick()
    compose.runOnIdle { assertEquals(grade to GradeColumn.Title, clicked) }
  }

  @Test fun adminTableSelectionAndActionMenusNeverOpenTheUnderlyingRow() {
    val calls = mutableListOf<String>()
    val columns = listOf(AdminTableColumn<String>("title", "Title") { Text(it) })
    var selected by mutableStateOf(listOf("B"))
    var loading by mutableStateOf(true)
    screen {
      MoleculeAdminTable(
        listOf("A", "B"),
        columns,
        { it },
        loading,
        skeletonRowCount = 2,
        onRowClick = { calls.add("open " + it) },
        bulkSelect = true,
        selectedIds = selected,
        onSelectedIdsChange = { selected = it },
        rowActions = { row -> listOf(MenuAction("remove", "Remove", destructive = true) { calls.add("remove " + row) }) },
        rowActionsLabel = { "Actions " + it },
        footer = { Text("Two rows") },
      )
    }
    compose.onNodeWithText("A").assertDoesNotExist()
    compose.runOnIdle { loading = false }
    compose.onNodeWithContentDescription("Select row A").performClick()
    compose.runOnIdle { assertEquals(listOf("B", "A"), selected) }
    compose.onNodeWithContentDescription("Select row B").performClick()
    compose.onNodeWithContentDescription("Actions B").performClick()
    compose.onNodeWithText("Remove").performClick()
    compose.onNodeWithText("A").performClick()
    compose.onNodeWithText("Two rows").assertExists()
    compose.runOnIdle {
      assertEquals(listOf("A"), selected)
      assertEquals(listOf("remove B", "open A"), calls)
    }
  }

  @Test fun transactionStatesPrioritizeLoadingRetryAndEmptyBeforeLocaleAndRowOverrides() {
    val item = TransactionRow("a", 0L, "Train", "TRAVEL", "Travel", "Bank", -35.0, true)
    var clicked: TransactionRow? = null
    var loading by mutableStateOf(true)
    var failed by mutableStateOf(true)
    var rows by mutableStateOf(emptyList<TransactionRow>())
    screen {
      MoleculeTransactionsTable(
        rows,
        loading,
        error =
          if (failed) {
            { Text("Offline") }
          } else {
            null
          },
        onRetry = { failed = false },
        categoryStyles = mapOf("travel" to CategoryStyle(Tone.Primary) { Text("Rail") }),
        formatDate = { "Day " + it },
        formatAmount = { value ->
          kotlin.math
            .abs(value)
            .toInt()
            .toString() + " EUR"
        },
        onRowClick = { clicked = it },
        headers = mapOf("description" to "Merchant"),
        emptyState = { Text("No items") },
        footer = { Text("Page 1") },
      )
    }
    compose.onNodeWithText("Offline").assertDoesNotExist()
    compose.runOnIdle { loading = false }
    compose.onNodeWithText("Offline").assertExists()
    compose.onNodeWithText("Try again").performClick()
    compose.onNodeWithText("No items").assertExists()
    compose.runOnIdle { rows = listOf(item) }
    for (label in listOf(
      "Merchant",
      "Rail",
      "Train",
      "Day 0",
      "Travel",
      "Bank",
      "+35 EUR",
      "Page 1",
    )) {
      compose.onNodeWithText(label).assertExists()
    }
    compose.onNodeWithText("Train").performClick()
    compose.runOnIdle { kotlin.test.assertTrue(clicked === item) }
    assertEquals("", item.copy(amount = Double.NaN).formattedAmount { formatCurrency(it) })
    assertEquals("-35", item.copy(isIncome = null).formattedAmount { "35" })
  }

  @Test fun pricingTableUsesPlanIdsAndGivesLinkDestinationsPriorityOverCallbacks() {
    val visits = mutableListOf<String>()
    val plans =
      listOf(
        PricingPlan(
          "plus",
          "Plus",
          "15",
          "monthly",
          "Extra space",
          true,
          PlanAction("Choose plus", "/upgrade") { visits.add("unexpected") },
        ),
        PricingPlan("base", "Basic", "0", action = PlanAction("Choose basic") { visits.add("basic") }),
      )
    val features =
      listOf(
        PricingFeature("Backups", mapOf("base" to PlanValue.Included(false), "plus" to PlanValue.Included(true)), "Files"),
        PricingFeature("Quota", mapOf("plus" to PlanValue.Content { Text("High") }, "base" to PlanValue.Label("1 GB"))),
      )
    screen { MoleculePricingTable(plans, features, { visits.add(it) }) }
    for (label in listOf(
      "Recommended",
      "Files",
      "Backups",
      "High",
      "1 GB",
      "Extra space",
      "monthly",
    )) {
      compose.onNodeWithText(label).assertExists()
    }
    val included = compose.onNodeWithText("✓").fetchSemanticsNode().boundsInRoot
    val absent = compose.onNodeWithText("—").fetchSemanticsNode().boundsInRoot
    kotlin.test.assertTrue(included.left < absent.left)
    compose.onNodeWithText("Choose plus").performClick()
    compose.onNodeWithText("Choose basic").performClick()
    compose.runOnIdle { assertEquals(listOf("/upgrade", "basic"), visits) }
  }

  @Test fun planReturnWaitsForIdentityAndAllowsRetryBeforeShowingReceipt() {
    var initialized by mutableStateOf(false)
    val checks = mutableListOf<String?>()
    val visits = mutableListOf<String>()
    screen {
      MoleculePlanUpdated(initialized, { visits.add(it) }, {
        checks.add(it)
        checks.size == 2
      }, provider = "billing", receiptHref = "/receipts", message = "Updated")
    }
    compose.onNodeWithText("Updated").assertDoesNotExist()
    compose.runOnIdle {
      kotlin.test.assertTrue(checks.isEmpty())
      initialized = true
    }
    compose.onNodeWithText("Updated").assertDoesNotExist()
    compose.onNodeWithText("Try again").performClick()
    compose.onNodeWithText("Updated").assertExists()
    compose.onNodeWithText("View receipt").performClick()
    compose.runOnIdle {
      assertEquals(listOf<String?>("billing", "billing"), checks)
      assertEquals(listOf("/receipts"), visits)
    }
  }

  @Test fun annotationClickSelectsThePinAndSurfaceCoordinatesStayNormalized() {
    var active by mutableStateOf<String?>(null)
    var surface: androidx.compose.ui.geometry.Offset? = null
    var small by mutableStateOf(false)
    val pins =
      listOf(
        AnnotationPin(
          "first",
          androidx.compose.ui.geometry
            .Offset(0.25f, 0.25f),
          "A",
        ) { Text("Note A") },
      )
    screen {
      MoleculeAnnotationLayer(
        pins,
        androidx.compose.ui.Modifier.size(
          if (small) LocalTokens.current.width / 2 else LocalTokens.current.width,
        ),
        active,
        {
          active =
            it
        },
        { surface = it },
      )
    }

    fun verifyPosition() {
      val layer = compose.onNodeWithContentDescription("Annotation layer").fetchSemanticsNode().boundsInRoot
      val marker =
        compose
          .onNodeWithContentDescription("A")
          .fetchSemanticsNode()
          .boundsInRoot.center
      assertEquals(0.25f, (marker.x - layer.left) / layer.width, 0.01f)
      assertEquals(0.25f, (marker.y - layer.top) / layer.height, 0.01f)
    }
    verifyPosition()
    compose.runOnIdle { small = true }
    verifyPosition()
    compose.runOnIdle { small = false }
    compose.onNodeWithText("Note A").assertDoesNotExist()
    compose.onNodeWithContentDescription("A").performClick().assertIsSelected()
    compose.onNodeWithText("Note A").assertIsDisplayed()
    compose.runOnIdle { assertEquals(null, surface) }
    compose.onNodeWithContentDescription("Annotation layer").performTouchInput { click(center) }
    compose.runOnIdle {
      val position = requireNotNull(surface)
      assertEquals(0.5f, position.x, 0.01f)
      assertEquals(0.5f, position.y, 0.01f)
      val pixels =
        androidx.compose.ui.geometry
          .Offset(10f, 40f)
      assertEquals(
        pixels,
        annotationPosition(
          pixels,
          androidx.compose.ui.unit
            .IntSize(100, 50),
          false,
        ),
      )
    }
  }

  @Test fun slideThumbnailExposesIndexSelectionAndSquareBounds() {
    var current by mutableStateOf(false)
    screen { MoleculeSlideThumbnail(7, current, { current = true }, SlideAspect.Square) { Text("Preview") } }
    val node = compose.onNodeWithContentDescription("Slide 7")
    val bounds = node.fetchSemanticsNode().boundsInRoot
    assertEquals(bounds.width, bounds.height)
    node.performClick().assertIsSelected()
    compose.onNodeWithText("Preview").assertExists()
  }

  @Test fun readerPinsTapOnlyNotesAndRespectsControlledKindSelection() {
    var shown by mutableStateOf(setOf("tap"))
    screen {
      androidx.compose.foundation.layout.Box(
        androidx.compose.ui.Modifier
          .size(LocalTokens.current.width),
      ) {
        MoleculeMarginNotes(
          listOf(MarginBlock("a", listOf("one", "two"), true) { Text("Paragraph") }),
          listOf(MarginNote("one", "tap", "Glossary content"), MarginNote("two", "extra", "Reference content")),
          listOf(NoteKind("tap", "Glossary", tapOnly = true), NoteKind("extra", "References", defaultOn = false)),
          shown,
          { shown = it },
          "Marked",
        )
      }
    }
    compose.onNodeWithText("Marked").assertExists()
    compose.onNodeWithText("Glossary content").assertDoesNotExist()
    compose.onNodeWithText("Pin the notes for this section").performClick()
    compose.onNodeWithText("Glossary content").assertExists()
    compose.onNodeWithText("References").performClick()
    compose.onNodeWithText("Reference content").assertExists()
    compose.onNodeWithText("Hide notes").performClick()
    compose.onNodeWithText("Glossary content").assertDoesNotExist()
    compose.onNodeWithText("Reference content").assertExists()
    compose.runOnIdle { assertEquals(setOf("tap", "extra"), shown) }
  }

  @Test fun carouselLoopsAndHonorsControlledNonWrappingSelection() {
    var controlled by mutableStateOf<Int?>(null)
    val visits = mutableListOf<Int>()
    screen {
      MoleculeCarousel(listOf({ Text("First slide") }, { Text("Second slide") }), controlled, { visits.add(it) }, loop = controlled == null)
    }
    compose.onNodeWithText("Previous").performClick()
    compose.onNodeWithText("Second slide").assertExists()
    compose.onNodeWithContentDescription("Go to slide 2").assertIsSelected()
    compose.onNodeWithText("Next").performClick()
    compose.onNodeWithText("First slide").assertExists()
    compose.runOnIdle { controlled = 0 }
    compose.onNodeWithText("Previous").performClick()
    compose.onNodeWithContentDescription("Go to slide 2").performClick()
    compose.onNodeWithText("First slide").assertExists()
    compose.runOnIdle { assertEquals(listOf(1, 0, 0, 1), visits) }
  }

  @OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)
  @Test
  fun galleryOverflowAndLightboxWrapAndResetOnReopen() {
    val images = listOf("Lake", "Fields", "Sky").map { GalleryItem(it, 400, 300, alt = it, caption = "Photo " + it) }
    var open by mutableStateOf(false)
    var first by mutableStateOf(0)
    val indexes = mutableListOf<Int>()
    val painter: @androidx.compose.runtime.Composable (String) -> androidx.compose.ui.graphics.painter.Painter = {
      androidx.compose.ui.graphics.painter
        .ColorPainter(MaterialTheme.colorScheme.primary)
    }
    screen {
      MoleculeImageGallery(images, painter, onSelect = {
        first = it
        open = true
      }, maxThumbnails = 2)
      MoleculePhotoLightbox(images, open, { open = false }, painter, first, { indexes.add(it) })
    }
    compose.onNodeWithText("+1").assertExists()
    compose.onNodeWithContentDescription("Fields").performClick()
    compose.onNodeWithText("Photo Fields").assertExists()
    compose.onNodeWithText("Close").performKeyInput { pressKey(androidx.compose.ui.input.key.Key.DirectionLeft) }
    compose.onNodeWithText("Photo Lake").assertExists()
    compose.onNodeWithText("Previous").performClick()
    compose.onNodeWithText("Photo Sky").assertExists()
    compose.onNodeWithText("Close").performClick()
    compose.runOnIdle { open = true }
    compose.onNodeWithText("Photo Fields").assertExists()
    compose.runOnIdle { assertEquals(listOf(0, 2), indexes) }
  }

  @Test fun galleryEditorDecodesPickedImagesAndRequiresConfirmationForRemoval() {
    val pixels = java.awt.image.BufferedImage(3, 2, java.awt.image.BufferedImage.TYPE_INT_ARGB)
    val png =
      java.io.ByteArrayOutputStream().use { output ->
        kotlin.test.assertTrue(javax.imageio.ImageIO.write(pixels, "png", output))
        output.toByteArray()
      }
    val image = PickedFile("small.png", png.size.toLong(), "image/png") { png }
    var slots by mutableStateOf(List<EditableImage?>(3) { null })
    val picker = FilePickerProvider { options -> options.select(listOf(image, image)) }
    screen { MoleculeImageGalleryEditor(slots, { slots = it }, picker, maxImages = 2) }
    compose.onNodeWithContentDescription("Add image 3").assertDoesNotExist()
    compose.onNodeWithContentDescription("Add image 2").performClick()
    compose.runOnIdle {
      assertEquals(2, slots.size)
      assertEquals(null, slots[0])
      assertEquals(3f, slots[1]?.painter?.intrinsicSize?.width)
    }
    compose.onNodeWithContentDescription("Remove image 2").performClick()
    compose.onNodeWithText("Cancel").performClick()
    compose.runOnIdle { assertEquals("small.png", slots[1]?.name) }
    compose.onNodeWithContentDescription("Remove image 2").performClick()
    compose.onNodeWithText("Confirm").performClick()
    compose.runOnIdle { kotlin.test.assertTrue(slots.all { it == null }) }
    assertEquals(listOf("a", "b", "c"), placeImages(listOf(null, "b", null), listOf("a", "c", "d"), null, 3))
  }

  @Test fun listingToggleRollsBackFailureAndAcceptsTheAuthoritativeCountWithoutOpeningCard() {
    val calls = mutableListOf<String>()
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    var failed = false
    screen {
      MoleculeListingGrid(
        listOf({
          val toggle =
            ListingToggle(ListingSelection(false, 2), "Saved", "Save", { failed = true }) {
              calls.add("save " + it)
              if (!failed) {
                gate.await()
                error("offline")
              }
              ListingSelection(true, 9)
            }
          MoleculeListingCard(toggle, { calls.add("open") }) {
            MoleculeListingCardMedia(overlay = { Text("New") }) { Text("Cover") }
            MoleculeListingCardBody("Journal", price = { Text("10 EUR") })
          }
        }),
        columns = 3,
      )
    }
    compose.onNodeWithText("Save 2").performClick()
    compose.onNodeWithText("Saved 3").assertIsSelected()
    gate.complete(Unit)
    compose.waitUntil(10000) { compose.onAllNodesWithText("Save 2").fetchSemanticsNodes().isNotEmpty() }
    compose.onNodeWithText("Save 2").performClick()
    compose.onNodeWithText("Saved 9").assertIsSelected()
    compose.onNodeWithText("Journal").performClick()
    compose.runOnIdle { assertEquals(listOf("save true", "save true", "open"), calls) }
  }

  @Test fun contactFormKeepsInvalidInputLocalAndRetainsFieldsUntilRetrySucceeds() {
    val attempts = mutableListOf<ContactValues>()
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    screen {
      MoleculeContactForm({
        attempts.add(it)
        if (attempts.size == 1) error("Please retry")
        gate.await()
      }, successContent = { Text("Received") }, extraFields = { Text("Contact preference") })
    }
    compose.onNodeWithText("Name").performTextReplacement("Sky")
    compose.onNodeWithText("Email").performTextReplacement("invalid")
    compose.onNodeWithText("Message").performTextReplacement("Hello")
    compose.onNodeWithText("Send message").assertIsNotEnabled()
    compose.onNodeWithText("Email").performTextReplacement("sky@example.org")
    compose.onNodeWithText("Send message").performClick()
    compose.onNodeWithText("Please retry").assertExists()
    compose.onNodeWithText("Contact preference").assertExists()
    compose.onNodeWithText("Send message").performClick()
    compose.onNodeWithText("Sending…").assertIsNotEnabled()
    gate.complete(Unit)
    compose.onNodeWithText("Received").assertExists()
    compose.runOnIdle { assertEquals(List(2) { ContactValues("Sky", "sky@example.org", "Hello") }, attempts) }
  }

  @Test fun onboardingSkipsWithoutCompletionAndFinishesBeforeClosing() {
    var open by mutableStateOf(true)
    val events = mutableListOf<String>()
    screen {
      MoleculeOnboardingModal(
        open,
        {
          events.add("close")
          open = false
        },
        listOf(
          OnboardingStep("first", "Start", { Text("Intro") }, { Text("Cover") }),
          OnboardingStep("second", "Finish", { Text("Last step") }),
        ),
        onComplete = { events.add("complete") },
      )
    }
    compose.onNodeWithText("Cover").assertExists()
    compose.onNodeWithText("Skip").performClick()
    compose.runOnIdle {
      assertEquals(listOf("close"), events)
      open = true
    }
    compose.onNodeWithText("Next").performClick()
    compose.onNodeWithText("Skip").assertDoesNotExist()
    compose.onNodeWithText("Back").performClick()
    compose.onNodeWithText("Intro").assertExists()
    compose.onNodeWithText("Next").performClick()
    compose.onNodeWithText("Get started").performClick()
    compose.runOnIdle { assertEquals(listOf("close", "complete", "close"), events) }
  }

  @Test fun embedSubstitutionLeavesUnknownTagsAndNotifiesOnlyAfterClipboardSuccess() {
    var copied: String? = null
    var written: String? = null
    var fail = true
    val clipboard =
      object : Clipboard {
        override suspend fun write(value: String) {
          if (fail) error("denied")
          written = value
        }

        override suspend fun read() = written
      }
    var values by mutableStateOf(EmbedValues.pixels(120, 80))
    screen {
      MoleculeEmbedSnippet("{{ width }} {{height}} {{theme}} {{unknown}}", clipboard, values, {
        values = it
      }, widthControl = true, themeControl = true, onCopy = {
        copied =
          it
      })
    }
    compose.onNodeWithText("120px 80px  {{unknown}}").assertExists()
    compose.onNodeWithText("Width").performTextReplacement("100%")
    compose.onNodeWithText("Theme").performClick()
    compose.onNodeWithText("Dark").performClick()
    compose.onNodeWithText("Copy").performClick()
    compose.onNodeWithText("Unable to copy").assertExists()
    compose.runOnIdle {
      assertEquals(null, copied)
      fail = false
    }
    compose.onNodeWithText("Copy").performClick()
    compose.onNodeWithText("Copied!").assertExists()
    compose.runOnIdle {
      assertEquals("100% 80px dark {{unknown}}", written)
      assertEquals(written, copied)
    }
  }

  @Test fun wordCloudShowsEmptyStateThenReportsOriginalWord() {
    val word = CloudWord("Cloud", 8.0)
    var picked: CloudWord? = null
    var words by mutableStateOf(emptyList<CloudWord>())
    screen { MoleculeWordCloud(words, onWordClick = { picked = it }) }
    compose.onNodeWithText("No words to display").assertExists()
    compose.runOnIdle { words = listOf(word) }
    compose.onNodeWithText("Cloud").performClick()
    compose.runOnIdle { kotlin.test.assertTrue(picked === word) }
  }

  @Test fun diffSplitRendersContextInBothPanesAndHidesLineNumbers() {
    var split by mutableStateOf(false)
    screen { MoleculeDiffViewer("Header\nold", "Header\nnew", split, !split, "sample.txt") }
    compose.onNodeWithText("sample.txt").assertExists()
    compose.onNodeWithText("Header").assertExists()
    compose.onNodeWithText("3").assertExists()
    compose.runOnIdle { split = true }
    compose.onAllNodesWithText("Header").assertCountEquals(2)
    compose.onNodeWithText("1").assertDoesNotExist()
    compose.onNodeWithText("old").assertExists()
    compose.onNodeWithText("new").assertExists()
    compose.onNodeWithText("+").assertExists()
    compose.onNodeWithText("-").assertExists()
  }

  @Test fun editorPreservesCanvasAcrossPanelMovesAndSeparatesDisabledActionsAndLinks() {
    var left by mutableStateOf(false)
    var opened by mutableStateOf(true)
    val calls = mutableListOf<String>()
    screen {
      MoleculeEditorLayout(topBar = {
        MoleculeEditorToolbar(
          "Document",
          { calls.add(it) },
          primary = listOf(EditorAction(MenuAction("save", "Save") { calls.add("save") }, ActionVariant.Solid)),
          secondary =
            listOf(
              EditorAction(MenuAction("help", "Help", href = "/help")),
              EditorAction(
                MenuAction("locked", "Locked", disabled = true) {
                  calls.add("unexpected")
                },
              ),
            ),
          badge = { Text("Draft") },
        )
      }, sidePanel = { Text("Layers") }, panelOpen = opened, panelOnLeft = left) { Text("Artboard") }
    }

    fun x(label: String) =
      compose
        .onNodeWithText(label)
        .fetchSemanticsNode()
        .boundsInRoot.left
    kotlin.test.assertTrue(x("Artboard") < x("Layers"))
    compose.runOnIdle { left = true }
    kotlin.test.assertTrue(x("Artboard") > x("Layers"))
    compose.onNodeWithText("Save").performClick()
    compose.onNodeWithText("Locked").assertIsNotEnabled()
    compose.onNodeWithText("Help").performClick()
    compose.runOnIdle {
      opened = false
      assertEquals(listOf("save", "/help"), calls)
    }
    compose.onNodeWithText("Layers").assertDoesNotExist()
    compose.onNodeWithText("Draft").assertExists()
    compose.onNodeWithText("Artboard").assertExists()
  }

  @Test fun drawingToolbarReportsTheChosenIdAndStacksToolsVertically() {
    var current by mutableStateOf("pen")
    screen {
      MoleculeDrawingToolbar(listOf(EditorTool("pen", "Pen"), EditorTool("box", "Box")), current, {
        current = it
      }, vertical = true) { Text("Extra") }
    }
    val pen = compose.onNodeWithContentDescription("Pen").assertIsSelected()
    val box = compose.onNodeWithContentDescription("Box")
    kotlin.test.assertTrue(pen.fetchSemanticsNode().boundsInRoot.top < box.fetchSemanticsNode().boundsInRoot.top)
    box.performClick().assertIsSelected()
    compose.onNodeWithText("Extra").assertExists()
    compose.runOnIdle { assertEquals("box", current) }
  }

  @OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)
  @Test
  fun layersProtectLockedSourcesAndCommitTrimmedNames() {
    var layers by mutableStateOf(
      listOf(EditorLayer("a", "Sky", opacity = 0.356, blendMode = "Screen"), EditorLayer("b", "Ground", locked = true)),
    )
    var current by mutableStateOf("b")
    val events = mutableListOf<String>()
    screen {
      MoleculeLayerPanel(layers, current, {
        current = it
      }, { id, name -> events.add("$id=$name") }, { events.add("hide $it") }, { events.add("lock $it") }, {
        layers =
          it
      })
    }
    compose.onNodeWithText("Screen · 36%").assertExists()
    compose.onNodeWithContentDescription("Rename layer, Ground").assertDoesNotExist()
    compose.onNodeWithContentDescription("Move up, Item 2 of 2").assertIsNotEnabled()
    compose.onNodeWithContentDescription("Move down, Item 1 of 2").performClick()
    compose.runOnIdle { assertEquals(listOf("b", "a"), layers.map { it.id }) }
    compose.onNodeWithText("Sky").performClick().assertIsSelected()
    compose.onNodeWithContentDescription("Hide layer, Sky").performClick()
    compose.onNodeWithContentDescription("Unlock layer, Ground").performClick()

    fun edit(
      value: String,
      key: androidx.compose.ui.input.key.Key,
    ) {
      compose.onNodeWithContentDescription("Rename layer, Sky").performClick()
      compose.onNodeWithContentDescription("Rename layer").performTextReplacement(value)
      compose.onNodeWithContentDescription("Rename layer").performKeyInput { pressKey(key) }
    }
    edit("Lost", androidx.compose.ui.input.key.Key.Escape)
    edit("   ", androidx.compose.ui.input.key.Key.Enter)
    edit(" Cloud ", androidx.compose.ui.input.key.Key.Enter)
    compose.runOnIdle {
      assertEquals(listOf("hide a", "lock b", "a=Cloud"), events)
      assertEquals(layers.reversed(), moveLayer(layers, -1, 50))
    }
  }

  @Test fun muscleBadgesExposeGroupNamesAndScaleTheSilhouette() {
    screen {
      androidx.compose.foundation.layout.Column {
        MoleculeMuscleGroupBadge(MuscleGroup.FullBody, compact = true, size = MuscleSize.Small)
        MoleculeMuscleGroupBadge(MuscleGroup.Quads, "Upper legs", size = MuscleSize.Large)
      }
    }
    val small = compose.onNodeWithContentDescription("Full body muscle group").fetchSemanticsNode()
    val large = compose.onNodeWithContentDescription("Upper legs muscle group").fetchSemanticsNode()
    kotlin.test.assertTrue(small.boundsInRoot.height < large.boundsInRoot.height)
    compose.onNodeWithText("Upper legs").assertExists()
    compose.onNodeWithText("Quads").assertDoesNotExist()
  }

  @Test fun weatherRoundsBelowZeroAndExposesTraceAndAlertAlternatives() {
    var alert by mutableStateOf<WeatherAlert?>(WeatherAlert.Warning)
    screen {
      MoleculeWeatherCard(
        "Reykjavík",
        -2.5,
        unit = "°C",
        condition = "Snow",
        alertLevel = alert,
        alertLabel = {
          Text("High winds")
        },
        highLowLabel = { Text("3° / -5°") },
        trace = listOf(WeatherPoint("10h", -2.6), WeatherPoint("11h", -2.6)),
      )
    }
    compose.onNodeWithText("-2°C").assertExists()
    compose.onNodeWithText("Snow").assertExists()
    compose.onNodeWithText("3° / -5°").assertExists()
    compose.onNodeWithContentDescription("10h -3°C, 11h -3°C").assertExists()
    compose.onNodeWithText("High winds").assertExists()
    compose.runOnIdle { alert = null }
    compose.onNodeWithText("High winds").assertDoesNotExist()
  }

  @Test fun generatedCredentialsRequireExplicitCopyAndPickTheDisplayedValue() {
    var picked = ""
    var copied = ""
    val clip =
      object : Clipboard {
        override suspend fun write(value: String) {
          copied = value
        }

        override suspend fun read() = copied
      }
    screen {
      MoleculePasswordGenerator(
        clip,
        defaultLength = 5,
        defaultCharset = PasswordCharset(false, false, true, false),
      ) { picked = it }
    }
    compose.onNodeWithText("Length: 8").assertExists()
    compose.onNodeWithText("Skip similar (0/O/1/l/I)").performClick()
    compose.onNodeWithText("Regenerate").performClick()
    compose.onNodeWithText("Use this password").performClick()
    compose.runOnIdle {
      assertEquals("", copied)
      kotlin.test.assertTrue(picked.length == 8 && picked.all { it in '2'..'9' })
    }
    compose.onNodeWithText(picked).assertExists()
    compose.onNodeWithText("Copy").performClick()
    compose.runOnIdle { assertEquals(picked, copied) }
  }

  @OptIn(kotlin.time.ExperimentalTime::class)
  @Test
  fun exifHidesPrivateLocationsAndAvoidsRepeatedCameraNames() {
    var show by mutableStateOf(false)
    var opened = ""
    val exif =
      ExifData(
        "Sony",
        "SONY Alpha",
        fNumber = 2.8,
        exposureTime = 0.008,
        iso = 199.9,
        focalLength = 35.0,
        focalLength35mm = Double.NaN,
        gpsLatitude = 1.5,
        gpsLongitude = -2.25,
      )
    screen { MoleculeExifPanel(exif, showGps = show) { opened = it } }
    compose.onNodeWithText("SONY Alpha").assertExists()
    compose.onNodeWithText("f/2.8 · 1/125 s · ISO 200 · 35 mm").assertExists()
    compose.onNodeWithText("35 mm equivalent").assertDoesNotExist()
    compose.onNodeWithText("GPS").assertDoesNotExist()
    compose.runOnIdle { show = true }
    compose.onNodeWithText("1° 30' 0.00\" N, 2° 15' 0.00\" W").performClick()
    compose.runOnIdle {
      assertEquals("https://www.openstreetmap.org/?mlat=1.500000&mlon=-2.250000#map=15/1.500000/-2.250000", opened)
      assertEquals(null, exif.copy(gpsLongitude = null).coordinates())
    }
  }

  @Test fun traceWaterfallSelectsByIdentityAndExposesMicroseconds() {
    val child = TraceSpan("b", "query", 0.0, 0.15, "a", "db", TraceStatus.Error)
    var picked by mutableStateOf<TraceSpan?>(null)
    var spans by mutableStateOf(listOf(child, TraceSpan("a", "request", 0.0, 1500.0)))
    screen { MoleculeTraceWaterfall(spans, selectedSpanId = picked?.id) { picked = it } }
    compose.onNodeWithText("Total: 1.5s").assertExists()
    compose.onNodeWithContentDescription("db · query · 150µs").performClick().assertIsSelected()
    compose.runOnIdle {
      assertEquals(child, picked)
      spans = emptyList()
    }
    compose.onNodeWithText("No spans to display.").assertExists()
  }

  @Test fun recorderRetriesDeniedCaptureThenPausesAndStopsAtLimit() {
    var calls = 0
    var paused = false
    var elapsed = 0.0
    val errors = mutableListOf<RecordingError>()
    val recordings = mutableListOf<AudioRecording>()
    val active =
      object : RecordingSession {
        override val result = kotlinx.coroutines.CompletableDeferred<RecordingResult>()

        override fun getDurationSeconds() = elapsed

        override fun pause() {
          paused = true
        }

        override fun resume() {
          paused = false
        }

        override fun stop() {
          val file = PickedFile("note.wav", 1, "audio/wav") { byteArrayOf(1) }
          result.complete(RecordingResult.Recorded(AudioRecording(file, elapsed.toInt())))
        }

        override fun discard() {
          result.complete(RecordingResult.Discarded)
        }
      }
    val provider =
      RecordingProvider {
        if (calls++ == 0) throw RecordingFailure(RecordingError.PermissionDenied)
        active
      }
    screen { MoleculeAudioRecorder(provider, { recordings.add(it) }, { errors.add(it) }, maxDurationSeconds = 2) }
    compose.onNodeWithText("Record").performClick()
    compose.onNodeWithText("Microphone permission denied. Allow access and try again.").assertExists()
    compose.onNodeWithText("Record").performClick()
    compose.onNodeWithText("Pause").performClick()
    compose.runOnIdle { kotlin.test.assertTrue(paused) }
    compose.onNodeWithText("Resume").performClick()
    compose.runOnIdle {
      kotlin.test.assertFalse(paused)
      elapsed = 2.2
    }
    compose.mainClock.advanceTimeBy(500)
    compose.onNodeWithText("Recorded").assertExists()
    compose.onNodeWithText("Elapsed 0:02").assertExists()
    compose.runOnIdle {
      assertEquals(listOf(RecordingError.PermissionDenied), errors)
      assertEquals(2, recordings.single().durationSeconds)
    }
  }

  @Test fun bentoHonorsNamedRegionsAndKeepsSpanningCardsOutOfLaterRows() {
    val items =
      listOf(
        BentoItem("b", 1, area = "bottom") {
          Text("Bottom")
        },
        BentoItem("a", 2, 2, "left") { Text("Left") },
        BentoItem("c", 1, area = "top") { Text("Top") },
      )
    val areas = listOf(listOf("left", "left", "top"), listOf("left", "left", "bottom"))
    screen { MoleculeBentoGrid(items, areas = areas) }

    fun rect(text: String) = compose.onNodeWithText(text).fetchSemanticsNode().boundsInRoot
    assertEquals(rect("Left").top, rect("Top").top)
    assertEquals(rect("Bottom").left, rect("Top").left)
    kotlin.test.assertTrue(rect("Left").right < rect("Top").left)
    kotlin.test.assertTrue(rect("Bottom").top > rect("Top").bottom)
    assertEquals(listOf(GridCell(0, 0, 1, 1), GridCell(1, 0, 2, 2), GridCell(0, 1, 1, 1)), bentoCells(items, 3, emptyList()))
    kotlin.test.assertFailsWith<IllegalArgumentException> { bentoCells(items, 2, listOf(listOf("left", "top"), listOf("bottom", "left"))) }
  }

  @Test fun homePrefersProfileNameThenEmailAndFinallyTheLocalizedWorld() {
    var user by mutableStateOf<Account?>(Account("1", "reader@example.org", "Reader"))
    screen { MoleculeHome(user) }
    compose.onNodeWithText("Hello, Reader!").assertExists()
    compose.runOnIdle { user = user?.copy(name = "") }
    compose.onNodeWithText("Hello, reader@example.org!").assertExists()
    compose.runOnIdle { user = null }
    compose.onNodeWithText("Hello, World!").assertExists()
  }

  @Test fun pricingPeriodChangesTheCheckoutAndReceiptActionPrefersHref() {
    val tier =
      BillingTier(
        "plus",
        "Plus",
        listOf(TierPrice(BillingPeriod.Month, "15", null), TierPrice(BillingPeriod.Year, "120", "yearly", "Save 60")),
        kotlinx.serialization.json.buildJsonObject { put("seats", kotlinx.serialization.json.JsonPrimitive(999999)) },
        true,
      )
    val requests = mutableListOf<String>()
    val billing =
      HttpBilling(
        Transport { _, path, body, _ ->
          requests.add("$path $body")
          Reply(kotlinx.serialization.json.buildJsonObject { put("updated", kotlinx.serialization.json.JsonPrimitive(true)) })
        },
      )
    var updated by mutableStateOf(false)
    screen {
      if (!updated) {
        MoleculePricingPage(billing, { requests.add(it) }, { updated = true }, listOf(tier))
      } else {
        MoleculePlanUpdatedPage("Plus", PlanAction("Back", "/home") { requests.add("wrong") }) { requests.add(it) }
      }
    }
    compose.onNodeWithText("Current plan").assertIsNotEnabled()
    compose.onNodeWithText("∞").assertExists()
    compose.onNodeWithText("Yearly").performClick().assertIsSelected()
    compose.onNodeWithText("Save 60").assertExists()
    compose.onNodeWithText("120").assertExists()
    compose.onNodeWithText("Upgrade to Plus").performClick()
    compose.onNodeWithText("You're now on the Plus plan").assertExists()
    compose.onNodeWithText("Back").performClick()
    compose.runOnIdle { assertEquals(listOf("""billing/checkout {"priceId":"yearly"}""", "/home"), requests) }
  }

  @Test fun billingPostsBeforeLoginAndRefreshesOnlyAfterSuccessfulCancellation() {
    val events = mutableListOf<String>()
    var canceled = false
    val billing =
      HttpBilling(
        Transport { _, path, _, _ ->
          events.add(path)
          val payload =
            when (path) {
              "billing/status" -> """{"planKey":"pro","category":"user","name":"Pro","isFree":false,"limits":{}}"""
              "billing/tiers" ->
                """{"data":[{"key":"pro","name":"Pro","prices":[{"period":"month","price":"25","stripePriceId":"p"}],
 "limits":{"maxTasks":999999}}]}"""
              "billing/cancel" -> """{"canceled":$canceled}"""
              else -> throw RequestFailure(401)
            }
          Reply(
            kotlinx.serialization.json.Json
              .parseToJsonElement(payload) as kotlinx.serialization.json.JsonObject,
          )
        },
      )
    var badge by mutableStateOf(false)
    screen {
      if (badge) {
        MoleculeBillingStatusBadge(billing) { events.add("done") }
      } else {
        MoleculeBillingPage(billing, false, { events.add(it) }, { events.add("wrong") })
      }
    }
    compose.onNodeWithText("Most popular").assertExists()
    compose.onNodeWithText("Max tasks").assertExists()
    compose.onNodeWithText("Unlimited").assertExists()
    compose.onNodeWithText("Upgrade to Pro").performClick()
    compose.runOnIdle {
      assertEquals(listOf("billing/tiers", "billing/checkout", "/login"), events)
      badge = true
    }
    compose.onNodeWithText("Current plan: Pro").assertExists()
    compose.onNodeWithText("Cancel subscription").performClick()
    compose.onNodeWithText("Could not cancel. Please try again.").assertExists()
    compose.runOnIdle {
      assertEquals("billing/cancel", events.last())
      canceled = true
    }
    compose.onNodeWithText("Cancel subscription").performClick()
    compose.runOnIdle { assertEquals(listOf("billing/status", "billing/cancel", "billing/cancel", "done"), events.takeLast(4)) }
  }

  @Test fun cardGridCollapsesAtNarrowWidthsAndRestoresEqualColumns() {
    var narrow by mutableStateOf(true)
    screen {
      val width = LocalTokens.current.width
      androidx.compose.foundation.layout.Box(
        androidx.compose.ui.Modifier
          .width(if (narrow)width / 2 else width),
      ) {
        MoleculeCardGrid(listOf({ Text("First") }, { Text("Second") }, { Text("Third") }))
      }
    }

    fun bounds(name: String) = compose.onNodeWithText(name).fetchSemanticsNode().boundsInRoot
    kotlin.test.assertTrue(bounds("First").top < bounds("Second").top)
    compose.runOnIdle { narrow = false }
    assertEquals(bounds("First").top, bounds("Third").top)
    kotlin.test.assertTrue(bounds("First").left < bounds("Second").left && bounds("Second").left < bounds("Third").left)
  }

  @Test fun deviceSettingsProtectCurrentSessionAndConfirmRemoteRevocation() {
    var attempts = 0
    val here = RegisteredDevice("here", "This laptop", "desktop", null, true)
    val phone = RegisteredDevice("other", "", "Phone", null, false)
    val api =
      object : RegisteredDevices {
        override suspend fun list() = if (attempts == 2) listOf(here) else listOf(here, phone)

        override suspend fun revoke(device: RegisteredDevice) {
          assertEquals(phone, device)
          attempts++
          if (attempts == 1) error("Retry")
        }
      }
    screen { MoleculeDevicesSection(api) }
    compose.onNodeWithText("Phone").assertExists()
    compose.onNodeWithText("Sign out").performClick()
    compose.onNodeWithText("Cancel").performClick()
    compose.runOnIdle { assertEquals(0, attempts) }
    compose.onNodeWithText("Sign out").performClick()
    compose.onNodeWithText("Sign out").performClick()
    compose.onNodeWithText("Could not update devices. Please try again.").assertExists()
    compose.onNodeWithText("Sign out").performClick()
    compose.onNodeWithText("Phone").assertDoesNotExist()
    compose.onNodeWithText("This laptop").assertExists()
    compose.onNodeWithText("Sign out").assertDoesNotExist()
    compose.runOnIdle { assertEquals(2, attempts) }
  }
}
