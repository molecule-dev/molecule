package dev.molecule

import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class IdeAndLivePreviewTest {
  @Test
  fun ideRegistryBondAndDefaultLayoutLifecycleMatchContract() {
    val registry = Registry()
    assertFalse(registry.hasIde())
    assertNull(registry.ideOrNull())
    val err = assertFailsWith<IllegalStateException> { registry.ide() }
    assertTrue(err.message.orEmpty().contains("IDE workspace provider not configured"))

    val storage = MemoryIdeStorageAdapter()
    val provider = createIdeProvider(IdeConfig(persistLayout = true, storage = storage))
    registry.bondIde(provider)
    assertTrue(registry.hasIde())
    assertSame(provider, registry.ide())
    assertEquals("default", provider.name)

    val initial = provider.getState()
    assertSame(initial, provider.getState())
    assertEquals(listOf("chat", "editor", "preview"), initial.layout.panels.map { it.id })
    assertEquals(listOf(25.0), initial.layout.sizes[IdePanelPosition.Left])
    assertEquals(listOf(50.0), initial.layout.sizes[IdePanelPosition.Center])
    assertEquals(listOf(25.0), initial.layout.sizes[IdePanelPosition.Right])
    assertEquals(emptyList<Double>(), initial.layout.sizes[IdePanelPosition.Bottom])
    assertNull(initial.activePanel)
    assertTrue(initial.collapsedPanels.isEmpty())
    assertFalse(initial.isFullscreen)

    val observed = mutableListOf<IdeState>()
    val unsubscribe = provider.subscribe { observed.add(it) }

    provider.togglePanel(IdePanelIds.CHAT)
    assertTrue(IdePanelIds.CHAT in provider.getState().collapsedPanels)
    assertNull(storage.getItem(DEFAULT_IDE_STORAGE_KEY))

    provider.resizePanel(IdePanelIds.CHAT, 32.5)
    assertEquals(listOf(32.5), provider.getLayout().sizes[IdePanelPosition.Left])
    assertNotNull(storage.getItem(DEFAULT_IDE_STORAGE_KEY))

    provider.resizePanel("non-existent", 40.0)
    val beforeActive = provider.getState()
    provider.setActivePanel(IdePanelIds.EDITOR)
    assertEquals(IdePanelIds.EDITOR, provider.getState().activePanel)
    assertTrue(beforeActive !== provider.getState())

    provider.setFullscreen(true)
    assertTrue(provider.getState().isFullscreen)

    provider.resetLayout()
    assertEquals(listOf(25.0), provider.getLayout().sizes[IdePanelPosition.Left])
    assertNull(provider.getState().activePanel)
    assertTrue(provider.getState().collapsedPanels.isEmpty())
    assertFalse(provider.getState().isFullscreen)

    val countBeforeUnsub = observed.size
    unsubscribe()
    provider.setActivePanel(IdePanelIds.PREVIEW)
    assertEquals(countBeforeUnsub, observed.size)
  }

  @Test
  fun idePersistenceHydrationCorruptJsonAndStorageErrorsMatchContract() {
    val memory = MemoryStorage()
    val adapter = memory.asIdeStorageAdapter()
    val first = createIdeProvider(IdeConfig(persistLayout = true, storageKey = "custom-ide", storage = adapter))
    first.togglePanel(IdePanelIds.PREVIEW)
    first.resizePanel(IdePanelIds.EDITOR, 60.0)

    val hydrated = createIdeProvider(IdeConfig(persistLayout = true, storageKey = "custom-ide", storage = adapter))
    assertEquals(listOf(60.0), hydrated.getLayout().sizes[IdePanelPosition.Center])
    assertTrue(hydrated.getState().collapsedPanels.isEmpty())

    adapter.setItem("corrupt-key", "{not valid json")
    val fallback = createIdeProvider(IdeConfig(persistLayout = true, storageKey = "corrupt-key", storage = adapter))
    assertEquals(listOf(50.0), fallback.getLayout().sizes[IdePanelPosition.Center])

    val throwingStorage =
      object : IdeStorageAdapter {
        override fun getItem(key: String): String = error("read denied")

        override fun setItem(
          key: String,
          value: String,
        ) = error("quota exceeded")

        override fun removeItem(key: String) = error("remove denied")
      }
    val resilient = createIdeProvider(IdeConfig(persistLayout = true, storage = throwingStorage))
    resilient.resizePanel(IdePanelIds.CHAT, 20.0)
    assertEquals(listOf(20.0), resilient.getLayout().sizes[IdePanelPosition.Left])
  }

  @Test
  fun ideTabsSplitsAndCommandRegistryMatchContract() {
    val provider = createIdeProvider()
    provider.openTab(IdeTab(id = "t1", title = "App.kt", isPreview = true))
    provider.openTab(IdeTab(id = "t2", title = "Main.kt", isPreview = true))
    assertEquals(listOf("t2"), provider.getState().tabs.map { it.id })
    assertEquals("t2", provider.getState().activeTabId)

    provider.markTabDirty("t2", true)
    provider.openTab(IdeTab(id = "t3", title = "Theme.kt", isPreview = true))
    assertEquals(listOf("t2", "t3"), provider.getState().tabs.map { it.id })

    provider.pinTab("t3", true)
    assertEquals(listOf("t3", "t2"), provider.getState().tabs.map { it.id })
    assertTrue(
      provider
        .getState()
        .tabs
        .first()
        .isPinned,
    )
    assertFalse(
      provider
        .getState()
        .tabs
        .first()
        .isPreview,
    )

    provider.openTab(IdeTab(id = "t4", title = "Notes.md"))
    provider.reorderTab(2, 1)
    assertEquals(listOf("t3", "t4", "t2"), provider.getState().tabs.map { it.id })

    provider.closeTab("t4")
    assertEquals(listOf("t3", "t2"), provider.getState().tabs.map { it.id })
    assertEquals("t2", provider.getState().activeTabId)

    provider.splitPanel(IdeSplitPane("s1", IdeSplitDirection.Horizontal, listOf("editor", "preview"), listOf(0.6, 0.4)))
    assertEquals(1, provider.getLayout().splits.size)
    provider.closeSplit("s1")
    assertTrue(provider.getLayout().splits.isEmpty())

    var ran = 0
    val disposeCmd =
      provider.registerCommand(
        IdeCommand(id = "fmt", label = "Format Document", shortcut = "mod+shift+f") { ran++ },
      )
    provider.registerCommand(IdeCommand(id = "disabled", label = "Disabled", enabled = false) { ran += 100 })
    assertEquals(2, provider.getCommands().size)
    assertTrue(provider.executeCommand("fmt"))
    assertFalse(provider.executeCommand("disabled"))
    assertFalse(provider.executeCommand("missing"))
    assertEquals(1, ran)
    disposeCmd()
    assertFalse(provider.executeCommand("fmt"))
  }

  @Test
  fun livePreviewBondUrlCacheBusterAndHistoryMatchContract() {
    val registry = Registry()
    assertFalse(registry.hasLivePreview())
    assertNull(registry.livePreviewOrNull())
    val err = assertFailsWith<IllegalStateException> { registry.livePreview() }
    assertTrue(err.message.orEmpty().contains("Live preview provider not configured"))

    val busted1 = withCacheBuster("https://app.test/home", 12345L)
    assertEquals("https://app.test/home?_r=12345", busted1)
    val busted2 = withCacheBuster("https://app.test/home?tab=1", 999L)
    assertEquals("https://app.test/home?tab=1&_r=999", busted2)
    assertEquals("https://app.test/home", stripCacheBuster(busted1))
    assertEquals("https://app.test/home?tab=1#top", stripCacheBuster("https://app.test/home?tab=1&_r=999#top"))
    assertEquals("https://app.test/home?foo_r=1", stripCacheBuster("https://app.test/home?foo_r=1"))
    assertEquals("not-a-url?_r=1", stripCacheBuster("not-a-url?_r=1"))
    assertTrue(isValidHttpUrl("https://app.test/path"))
    assertFalse(isValidHttpUrl("javascript:alert(1)"))
    assertFalse(isValidHttpUrl("data:text/html,hi"))
    assertFalse(isValidHttpUrl("about:blank"))

    val openedExternal = mutableListOf<String>()
    val preview =
      createLivePreviewProvider(
        IframePreviewConfig(
          defaultUrl = "https://app.test",
          externalOpener = { openedExternal.add(it) },
        ),
      )
    registry.bondLivePreview(preview)
    assertTrue(registry.hasLivePreview())
    assertSame(preview, registry.livePreview())

    assertEquals(0, preview.getState().loadNonce)
    preview.setUrl("https://app.test")
    assertEquals(1, preview.getState().loadNonce)
    assertTrue(preview.getState().isLoading)
    preview.setUrl("https://app.test")
    assertEquals(1, preview.getState().loadNonce)

    preview.notifyLoaded()
    assertFalse(preview.getState().isLoading)
    assertTrue(preview.getState().isConnected)

    preview.recordNavigation("javascript:alert(1)")
    assertEquals("https://app.test", preview.getState().currentUrl)

    preview.recordNavigation("https://app.test/dashboard?_r=555")
    assertEquals("https://app.test/dashboard", preview.getState().currentUrl)
    assertEquals("https://app.test", preview.getUrl())
    assertEquals(1, preview.getState().loadNonce)
    assertTrue(preview.canGoBack())
    assertFalse(preview.canGoForward())

    preview.back()
    assertEquals("https://app.test", preview.getState().currentUrl)
    assertEquals(1, preview.getState().loadNonce)
    assertFalse(preview.canGoBack())
    assertTrue(preview.canGoForward())

    preview.recordNavigation("https://app.test/canonical", isReplace = true)
    assertEquals("https://app.test/canonical", preview.getState().currentUrl)
    assertTrue(preview.canGoForward())

    preview.forward()
    assertEquals("https://app.test/dashboard", preview.getState().currentUrl)

    assertTrue(preview.openExternal())
    assertEquals(listOf("https://app.test/dashboard"), openedExternal)

    preview.refresh()
    assertEquals(1, preview.getRefreshKey())
    assertEquals("https://app.test/dashboard", preview.getUrl())
    assertEquals(2, preview.getState().loadNonce)

    preview.navigateTo("settings")
    assertEquals("https://app.test/dashboard/settings", preview.getUrl())
    assertEquals(3, preview.getState().loadNonce)

    preview.notifyError("Connection refused")
    assertEquals("Connection refused", preview.getState().error)
    assertFalse(preview.getState().isLoading)
  }

  @Test
  fun livePreviewDevicesOrientationZoomHmrAndConsoleCaptureMatchContract() {
    var clockMs = 1000L
    val preview =
      createLivePreviewProvider(
        IframePreviewConfig(
          defaultUrl = "https://app.test",
          maxConsoleEntries = 2,
          nowMs = { clockMs },
        ),
      )

    preview.setDevice(DeviceFrame.Mobile)
    assertEquals(375 to 667, previewViewportFor(DeviceFrame.Mobile, PreviewOrientation.Portrait))
    preview.toggleOrientation()
    assertEquals(PreviewOrientation.Landscape, preview.getState().orientation)
    assertEquals(667 to 375, previewViewportFor(DeviceFrame.Mobile, PreviewOrientation.Landscape))

    preview.setDevice(DeviceFrame.Desktop)
    assertEquals(PreviewOrientation.Portrait, preview.getState().orientation)
    preview.setOrientation(PreviewOrientation.Landscape)
    assertEquals(PreviewOrientation.Portrait, preview.getState().orientation)

    preview.setZoom(10.0)
    assertEquals(MAX_PREVIEW_ZOOM, preview.getState().zoom)
    preview.setZoom(0.05)
    assertEquals(MIN_PREVIEW_ZOOM, preview.getState().zoom)
    preview.setZoom(Double.NaN)
    assertEquals(MIN_PREVIEW_ZOOM, preview.getState().zoom)

    clockMs = 2000L
    preview.hmrReload(listOf("src/App.tsx"))
    assertEquals(1, preview.getState().hmrCount)
    assertEquals(listOf("src/App.tsx"), preview.getState().lastHmrPaths)
    assertEquals(0, preview.getState().loadNonce)

    clockMs = 3000L
    preview.recordConsoleMessage(PreviewConsoleLevel.Warn, "first warn")
    clockMs = 4000L
    preview.recordConsoleMessage(PreviewConsoleLevel.Error, "second err", "app.js", 42, 7)
    assertEquals(2, preview.getState().consoleMessages.size)
    assertEquals(
      "second err",
      preview
        .getState()
        .consoleMessages
        .last()
        .message,
    )

    preview.recordRuntimeError("TypeError", "at App.tsx:10")
    assertEquals(1, preview.getState().runtimeErrors.size)
    preview.clearConsole()
    assertTrue(preview.getState().consoleMessages.isEmpty())
    assertTrue(preview.getState().runtimeErrors.isEmpty())
  }

  @Test
  fun idePanelTreeSplitsResizeBoundsCollapseRestoreAndPersistenceMatchContract() {
    val root = IdePanelTreeNode.Leaf(IdePanelIds.EDITOR, sizePercent = 100.0)
    val split1 = splitPanelTree(root, IdePanelIds.EDITOR, IdePanelIds.PREVIEW, IdeSplitDirection.Horizontal, "s-main", 0.6)
    val split2 = splitPanelTree(split1, IdePanelIds.PREVIEW, IdePanelIds.TERMINAL, IdeSplitDirection.Vertical, "s-right", 0.7)
    assertEquals(listOf("editor", "preview", "terminal"), flattenPanelTree(split2))
    assertNotNull(findPanelNode(split2, IdePanelIds.TERMINAL))

    val afterRemove = removePanelFromTree(split2, IdePanelIds.TERMINAL)
    assertEquals(listOf("editor", "preview"), flattenPanelTree(assertNotNull(afterRemove)))

    val resizedRatios = resizeSplitRatios(listOf(0.5, 0.5), 0, 0.45, minRatio = 0.15)
    assertEquals(0.85, resizedRatios[0], 1e-6)
    assertEquals(0.15, resizedRatios[1], 1e-6)

    assertEquals(35.0, clampPanelSize(25.0, 100.0, 1000.0), 1e-6)
    assertEquals(MAX_PANEL_PERCENT, clampPanelSize(70.0, 500.0, 1000.0), 1e-6)
    assertEquals(MIN_PANEL_PERCENT, clampPanelSize(15.0, -500.0, 1000.0), 1e-6)
    assertEquals(MAX_PANEL_PERCENT, clampPanelSize(50.0, 1.0, 0.0), 1e-6)

    val customLayout =
      IdeLayout(
        panels =
          listOf(
            IdePanel("p1", IdePanelPosition.Left, defaultSize = 20.0, collapsible = true),
            IdePanel("p2", IdePanelPosition.Left, defaultSize = 30.0, collapsible = true),
            IdePanel("p3", IdePanelPosition.Center, defaultSize = 50.0, collapsible = false),
          ),
        sizes = mapOf(IdePanelPosition.Left to listOf(22.0, 28.0)),
      )
    assertEquals(22.0, livePanelSize(customLayout, customLayout.panels, 0))
    assertEquals(28.0, livePanelSize(customLayout, customLayout.panels, 1))
    assertEquals(50.0, livePanelSize(customLayout, customLayout.panels, 2))

    val (collapsed, _) = collapseIdePanel(IdePanelCollapseState(), customLayout, "p1")
    assertTrue("p1" in collapsed.collapsedPanels)
    assertEquals(22.0, collapsed.restoredSizes["p1"])
    val (unchangedNonCollapsible, _) = collapseIdePanel(collapsed, customLayout, "p3")
    assertFalse("p3" in unchangedNonCollapsible.collapsedPanels)
    val (restored, restoredLayout) = restoreIdePanel(collapsed, customLayout, "p1")
    assertFalse("p1" in restored.collapsedPanels)
    assertEquals(22.0, restoredLayout.sizes[IdePanelPosition.Left]?.first())

    var strip = IdeTabStripState()
    strip = openIdeTab(strip, IdeTab("a", "A.kt"))
    strip = openIdeTab(strip, IdeTab("b", "B.kt"))
    strip = openIdeTab(strip, IdeTab("c", "C.kt"))
    strip = pinIdeTab(strip, "c")
    assertEquals(listOf("c", "a", "b"), strip.tabs.map { it.id })
    assertEquals(3, closeIdeTab(strip, "c").tabs.size)
    assertEquals(2, closeIdeTab(strip, "c", forcePinned = true).tabs.size)
    val onlyPinnedAndA = closeOtherIdeTabs(strip, "a")
    assertEquals(listOf("c", "a"), onlyPinnedAndA.tabs.map { it.id })
    val keepUpToA = closeIdeTabsToRight(strip, "a")
    assertEquals(listOf("c", "a"), keepUpToA.tabs.map { it.id })
    val reordered = reorderIdeTab(strip, 2, 1)
    assertEquals(listOf("c", "b", "a"), reordered.tabs.map { it.id })
    val unpinned = unpinIdeTab(reordered, "c")
    assertFalse(unpinned.tabs.first { it.id == "c" }.isPinned)

    val snapshot =
      IdePanelSnapshot(
        layout = DEFAULT_IDE_LAYOUT,
        tree = split2,
        collapsedPanels = setOf(IdePanelIds.CHAT),
        restoredSizes = mapOf(IdePanelIds.CHAT to 25.0),
        tabs = strip.tabs,
        activeTabId = strip.activeTabId,
      )
    val persistence = IdePanelPersistence(MemoryIdeStorageAdapter())
    assertTrue(persistence.save(snapshot))
    val loaded = assertNotNull(persistence.load())
    assertEquals(snapshot.layout.panels.map { it.id }, loaded.layout.panels.map { it.id })
    assertEquals(flattenPanelTree(split2), flattenPanelTree(assertNotNull(loaded.tree)))
    assertEquals(setOf(IdePanelIds.CHAT), loaded.collapsedPanels)
    assertEquals(25.0, loaded.restoredSizes[IdePanelIds.CHAT])
    assertEquals(strip.tabs.map { it.id }, loaded.tabs.map { it.id })
    persistence.clear()
    assertNull(persistence.load())
  }

  @Test
  fun idePanelLogicCommandsSettingsShortcutsAndDeviceCycleMatchContract() {
    assertEquals(28, IDE_COMMANDS.size)
    assertEquals(6, IDE_COMMAND_CATEGORIES.size)
    val groups = groupIdeCommandsByCategory()
    assertEquals(6, groups.size)
    assertTrue(isRegistryCommandId("share"))
    assertFalse(isRegistryCommandId("deploy"))

    val hostCommands =
      IDE_COMMANDS +
        IdeCommandDef(
          id = "teamsay",
          label = "/teamsay",
          description = "Team note",
          category = IdeCommandCategoryKey.Collaborate,
          aliases = listOf("t"),
          sideChannel = true,
          viewerSafe = true,
        )
    assertTrue(matchesSideChannelCommand(hostCommands, "/teamsay hello"))
    assertTrue(matchesSideChannelCommand(hostCommands, "/t hi"))
    assertFalse(matchesSideChannelCommand(hostCommands, "/help"))

    assertEquals(14, IDE_SETTINGS.size)
    assertEquals("/model --plan", IDE_SETTINGS.first { it.id == IdeSettingKey.PlanModel }.editInput)

    val macEvent = IdeKeyEvent(key = "F", metaKey = true, ctrlKey = true, shiftKey = true)
    assertEquals("mod+ctrl+shift+f", serializeShortcutEvent(macEvent, isMac = true))
    val winEvent = IdeKeyEvent(key = "F", ctrlKey = true, shiftKey = true)
    assertEquals("mod+shift+f", serializeShortcutEvent(winEvent, isMac = false))
    assertEquals("mod+shift+f", normalizeShortcutKeys(" Mod + Shift + F "))

    val s1 = IdeKeyboardShortcut(keys = "mod+k", allowInInput = true, allowInEditor = false, label = "first")
    val s2 = IdeKeyboardShortcut(keys = "mod+k", allowInInput = false, allowInEditor = true, label = "second")
    val monacoEvt = IdeKeyEvent(key = "k", ctrlKey = true, targetTag = "TEXTAREA", inMonacoEditor = true)
    assertTrue(isShortcutBlockedByFocus(s1, monacoEvt))
    assertEquals("second", findIdeKeyboardShortcut(listOf(s1, s2), monacoEvt, isMac = false)?.label)

    assertEquals(listOf(DeviceFrame.None, DeviceFrame.Desktop, DeviceFrame.Tablet, DeviceFrame.Mobile), DEVICE_FRAMES)
    assertFalse(isDeviceRotatable(DeviceFrame.Desktop))
    assertTrue(isDeviceRotatable(DeviceFrame.Tablet))
    assertEquals(ResolvedDeviceSize("1024px", "768px"), resolveDeviceSize(DeviceFrame.Tablet, PreviewOrientation.Landscape))
    assertEquals(ResolvedDeviceSize("100%", "100%"), resolveDeviceSize(DeviceFrame.None, PreviewOrientation.Landscape))
    assertEquals("device-mobile", deviceIconName(DeviceFrame.Mobile))
  }

  @Test
  fun idePanelLogicAutoCommitActivityReportShareTimestampsAvatarAndTestsMatchContract() {
    assertEquals(DEFAULT_AUTO_COMMIT_SECONDS, resolveAutoCommitSeconds(null))
    assertEquals(0, resolveAutoCommitSeconds(0.0))
    assertEquals(7, resolveAutoCommitSeconds(7.9))

    var ac = autoCommitReducer(AUTO_COMMIT_DISABLED, AutoCommitAction.Hydrate(5))
    assertTrue(isAutoCommitEnabled(ac))
    assertFalse(isAutoCommitArmed(ac))
    ac = autoCommitReducer(ac, AutoCommitAction.Reset)
    assertEquals(5, ac.remaining)
    assertFalse(isAutoCommitCountdownVisible(ac))
    ac = autoCommitReducer(ac, AutoCommitAction.Tick)
    ac = autoCommitReducer(ac, AutoCommitAction.Tick)
    assertEquals(3, ac.remaining)
    assertTrue(isAutoCommitCountdownVisible(ac))
    assertEquals("3s", formatAutoCommitBadge(ac))
    ac = autoCommitReducer(ac, AutoCommitAction.Tick)
    ac = autoCommitReducer(ac, AutoCommitAction.Tick)
    ac = autoCommitReducer(ac, AutoCommitAction.Tick)
    assertTrue(isAutoCommitDue(ac))
    val atZero = ac
    assertSame(atZero, autoCommitReducer(atZero, AutoCommitAction.Tick))
    ac = autoCommitReducer(ac, AutoCommitAction.Fired)
    assertNull(ac.remaining)
    assertEquals(ParsedAutoCommitCommand(10), parseAutoCommitCommand("/autocommit 10"))
    assertEquals(ParsedAutoCommitCommand(null), parseAutoCommitCommand("/autocommit"))
    assertNull(parseAutoCommitCommand("/commit"))

    val act = activityFromEvent(id = "a1", type = "email", status = "delivered", recipient = "u@test.dev", summary = "Welcome")
    assertEquals("mail", activityIconName(act.type))
    assertEquals("#3fb950", activityStatusColors(act.status).fg)
    assertEquals("Welcome → u@test.dev", activitySummaryLine(act))
    assertEquals(1, filterActivitiesByType(listOf(act), IdeActivityType.Email).size)
    assertEquals(0, filterActivitiesByType(listOf(act), IdeActivityType.Sms).size)

    clearCustomEventCards()
    registerCustomEventCard("billing") { data ->
      ChatEventCard(text = "Limit ${data?.get("limit")}", tone = ChatEventCardTone.Upgrade, critical = true)
    }
    val card = getCustomEventCardFactory("billing")?.invoke(mapOf("limit" to JsonPrimitive("ai_cost")))
    assertEquals(ChatEventCardTone.Upgrade, card?.tone)
    clearCustomEventCards()

    assertEquals("Broken button", parseReportCommand("/bug Broken button"))
    val form = ReportFormState(title = "  Bug  ", description = "  Details ", steps = "  ")
    assertTrue(isReportFormValid(form))
    val payload = buildReportPayload(form, ReportClientInfo())
    assertNull(payload.steps)
    assertNull(payload.clientInfo)
    assertEquals("ide.chat.report.submittedWithLink", formatReportConfirmation(ReportResult(ok = true, url = "https://gh/1")).key)

    assertEquals(ShareCommand.Create(IdeShareRole.Viewer), parseShareCommand("/share"))
    assertEquals(ShareCommand.Create(IdeShareRole.Editor), parseShareCommand("/share EDITOR"))
    assertEquals(ShareCommand.Invalid("admin"), parseShareCommand("/share admin"))
    assertTrue(isShareRole("commenter"))
    assertEquals(
      "https://app.test/share/abc",
      buildShareUrl(ShareLinkResult(slug = "abc", role = IdeShareRole.Viewer), "https://app.test/"),
    )

    assertTrue(parseChatTimestampsVisible("true"))
    assertFalse(parseChatTimestampsVisible("false"))
    assertEquals(TimestampsCommand.SetVisible(true), parseTimestampsCommand("/timestamps on"))
    assertEquals(TimestampsCommand.Toggle, parseTimestampsCommand("/timestamps"))
    val shownSlots =
      planChatTimestamps(
        slots =
          listOf(
            ChatTimestampSlot("m1", 60_000L),
            ChatTimestampSlot("m2", 65_000L),
            ChatTimestampSlot("m3", 120_000L),
          ),
        visible = true,
      )
    assertEquals(setOf("m1", "m3"), shownSlots)

    assertEquals("https://cdn.test/a.png", resolveUserAvatar("  https://cdn.test/a.png  "))
    assertTrue(hasRenderableAvatar("data:image/png;base64,AAA"))
    assertNull(resolveUserAvatar("javascript:alert(1)"))
    assertNull(resolveUserAvatar("https://a.test/" + "x".repeat(MAX_AVATAR_SRC_LENGTH)))

    assertTrue(ideFuzzyScore("qu", "Quick Open") > ideFuzzyScore("qu", "q---u"))
    assertTrue(ideFuzzyScore("qu", "Quick Open") > ideFuzzyScore("qu", "xqu"))
    assertEquals(-1, ideFuzzyScore("xyz", "Quick Open"))

    val items =
      listOf(
        IdeTestItem("u1", IdeTestKind.Unit, ".", "root.test.ts"),
        IdeTestItem("u2", IdeTestKind.Unit, "api", "a.test.ts"),
        IdeTestItem("e1", IdeTestKind.E2e, "app", "login.spec.ts"),
      )
    val testGroups = groupIdeTests(items)
    assertEquals(IdeTestKind.E2e, testGroups.first().kind)
    assertNull(testGroups.last().label)
    assertEquals("login", parseIdeTestCommand("/tests login"))
    assertEquals(1, filterIdeTests(items, "login").size)

    var runState = applyIdeTestRunEvent(EMPTY_IDE_TESTS_RUN_STATE, IdeTestRunEvent.Start("r1", listOf("e1"), 100L))
    runState = applyIdeTestRunEvent(runState, IdeTestRunEvent.Output("e1", "running..."))
    runState =
      applyIdeTestRunEvent(
        runState,
        IdeTestRunEvent.Result("e1", IdeTestResultEntry(IdeTestStatus.Passed, durationMs = 50L, passed = 3)),
      )
    runState = applyIdeTestRunEvent(runState, IdeTestRunEvent.Done(IdeTestRunOutcome.Completed, durationMs = 55L))
    assertFalse(runState.running)
    assertEquals(IdeTestRunOutcome.Completed, runState.outcome)
    assertEquals(3, runState.results["e1"]?.passed)
  }
}
