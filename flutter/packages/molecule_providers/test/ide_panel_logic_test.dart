import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/chat_history.dart';
import 'package:molecule_providers/src/ide/ide.dart';
import 'package:molecule_providers/src/ide_picker.dart';
import 'package:molecule_providers/src/live_preview.dart';
import 'package:molecule_providers/src/models.dart';
import 'package:molecule_providers/src/preferences.dart';
import 'package:molecule_providers/src/voice.dart';
import 'package:molecule_providers/src/workspace.dart';

class _FakeVoiceDriver implements VoiceDriver {
  @override
  bool recognitionSupported = true;
  @override
  bool synthesisSupported = false;

  ValueChanged<VoiceTranscript>? onTranscript;
  ValueChanged<VoiceFailure>? onError;
  VoidCallback? onEnded;
  bool aborted = false;

  @override
  void listen(
    RecognitionOptions options,
    VoidCallback started,
    ValueChanged<VoiceTranscript> transcript,
    ValueChanged<VoiceFailure> error,
    VoidCallback ended,
  ) {
    onTranscript = transcript;
    onError = error;
    onEnded = ended;
    started();
  }

  @override
  void abort() {
    aborted = true;
  }

  @override
  Future<void> speak(String text, SynthesisOptions options) async {}
  @override
  void cancel() {}
  @override
  Future<List<VoiceDescriptor>> voices() async => const [];
}

void main() {
  test('command metadata, category grouping, side-channel matching, viewer gating and settings metadata', () {
    final groups = groupCommandsByCategory();
    expect(groups, hasLength(commandCategories.length));
    expect(ideCommands.any((c) => c.id == 'share'), isTrue);
    expect(
      ideCommands.any((c) => c.id == 'test' && c.aliases.contains('tests')),
      isTrue,
    );

    final custom = [
      ...ideCommands,
      const CommandDef(
        id: 'teamsay',
        label: '/teamsay',
        description: 'Team chat',
        category: CommandCategoryKey.collaborate,
        aliases: ['t'],
        sideChannel: true,
        viewerSafe: true,
      ),
    ];
    expect(matchesSideChannelCommand(custom, '/t hello team'), isTrue);
    expect(matchesSideChannelCommand(custom, '/commit'), isFalse);

    // Viewers only see viewerSafe commands
    final viewerMenu = filterCommandMenu('', isViewer: true);
    expect(viewerMenu.every((c) => c.viewerSafe), isTrue);
    expect(viewerMenu.any((c) => c.id == 'commit'), isFalse);
    expect(viewerMenu.any((c) => c.id == 'help'), isTrue);

    // Settings metadata & sounds
    final settings = parseChatProjectSettings({
      'chatModel': 'gpt-6.2',
      'planModel': 'gemini-4',
      'autoCommitSeconds': 10,
      'maxLoops': 75,
      'hooks': ['pre-write'],
    });
    final rows = buildSettingsList(settings, timestampsVisible: true);
    expect(rows, hasLength(ideSettings.length));
    expect(
      rows.firstWhere((r) => r.meta.id == SettingKey.autoCommit).value,
      '10s',
    );
    expect(
      rows.firstWhere((r) => r.meta.id == SettingKey.hooks).value,
      '1 configured',
    );
    expect(
      rows.firstWhere((r) => r.meta.id == SettingKey.timestamps).value,
      'On',
    );

    final sounds = parseSoundsConfig({'error': 'always', 'askUser': 'off'});
    expect(
      shouldPlaySound(sounds, SoundEvent.error, windowFocused: true),
      isTrue,
    );
    expect(
      shouldPlaySound(sounds, SoundEvent.askUser, windowFocused: false),
      isFalse,
    );
    final cycled = cycleSoundsConfig(sounds, SoundEvent.askUser);
    expect(cycled[SoundEvent.askUser], SoundMode.unfocused);
    expect(summarizeSounds(defaultSoundsConfig), '4/5');
  });

  test('keyboard shortcut serialization, platform formatting, focus blocking and matching', () {
    expect(normalizeShortcutKeys(' MOD + Shift + P '), 'mod+shift+p');
    expect(formatShortcutForPlatform('mod+shift+p', isMac: true), '⌘⇧P');
    expect(
      formatShortcutForPlatform('mod+shift+p', isMac: false),
      'Ctrl+Shift+P',
    );

    const event = KeyDownEvent(
      physicalKey: PhysicalKeyboardKey.keyK,
      logicalKey: LogicalKeyboardKey.keyK,
      timeStamp: Duration.zero,
    );
    expect(serializeKeyEvent(event, isMac: true, metaPressed: true), 'mod+k');
    expect(
      serializeKeyEvent(
        event,
        isMac: false,
        ctrlPressed: true,
        shiftPressed: true,
      ),
      'mod+shift+k',
    );

    final shortcuts = [
      IdeKeyboardShortcut(
        id: 'palette',
        keys: 'mod+k',
        label: 'Command Palette',
        handler: () {},
        allowInInput: false,
        allowInEditor: false,
      ),
      IdeKeyboardShortcut(
        id: 'fallback',
        keys: 'mod+k',
        label: 'Editor Command',
        handler: () {},
        allowInInput: true,
        allowInEditor: true,
      ),
    ];
    // Outside input -> first matches
    expect(findKeyboardShortcut(shortcuts, 'mod+k')?.id, 'palette');
    // Inside input -> first blocked, second matches
    expect(
      findKeyboardShortcut(shortcuts, 'mod+k', inputFocused: true)?.id,
      'fallback',
    );
    // Inside editor -> first blocked even if allowInInput were true
    expect(
      findKeyboardShortcut(shortcuts, 'mod+k', editorFocused: true)?.id,
      'fallback',
    );
  });

  test('device frame cycle, portrait/landscape sizing, viewport queries, custom event cards and workspace panel sizing', () {
    expect(deviceFrames, [
      DeviceFrame.none,
      DeviceFrame.desktop,
      DeviceFrame.tablet,
      DeviceFrame.mobile,
    ]);
    expect(isDeviceRotatable(DeviceFrame.none), isFalse);
    expect(isDeviceRotatable(DeviceFrame.desktop), isFalse);
    expect(isDeviceRotatable(DeviceFrame.tablet), isTrue);
    expect(isDeviceRotatable(DeviceFrame.mobile), isTrue);
    expect(resolveDeviceSize(DeviceFrame.mobile, PreviewOrientation.portrait), (
      width: 375.0,
      height: 667.0,
    ));
    expect(
      resolveDeviceSize(DeviceFrame.mobile, PreviewOrientation.landscape),
      (width: 667.0, height: 375.0),
    );
    expect(deviceIconName(DeviceFrame.tablet), 'device-tablet');
    expect(isNarrowViewport(767), isTrue);
    expect(isNarrowViewport(768), isFalse);
    expect(ideCustomIconNames, contains('device-mobile'));

    clearCustomEventCardsForTests();
    registerCustomEventCard(
      'build_degraded',
      (data) => ChatEventCard(
        text: 'Degraded: ${data?['reason']}',
        tone: ChatEventCardTone.upgrade,
        critical: true,
      ),
    );
    final resolved = cardEventToSystemCard({
      'name': 'build_degraded',
      'data': {'reason': 'quota'},
    });
    expect(resolved?.text, 'Degraded: quota');
    expect(resolved?.critical, isTrue);
    clearCustomEventCardsForTests();

    final layout = WorkspaceLayout(
      defaultWorkspaceLayout.panels,
      sizes: const {
        PanelPosition.left: [32],
        PanelPosition.center: [48],
        PanelPosition.right: [20],
      },
    );
    expect(livePanelSize(layout, layout.panels, 0), 32);
    expect(defaultSearchExcludedDirs, contains('node_modules'));

    // Explorer expand persistence + quick picker ranking
    final storage = MemoryStorage();
    final prefs = PreferenceStore(resolve: () => storage);
    saveExpandState('tree', (
      expanded: {'src'},
      collapsed: {'dist'},
    ), store: prefs);
    final loaded = loadExpandState('tree', store: prefs);
    expect(loaded.expanded, {'src'});
    expect(loaded.collapsed, {'dist'});
    prefs.dispose();

    final ranked = rankQuickPickerItems(const [
      QuickPickerItem('1', 'lib/main.dart'),
      QuickPickerItem('2', 'lib/src/search.dart'),
    ], 'src');
    expect(ranked.single.id, '2');
  });

  test('activity cards, auto-commit reducer and commands, commit trailer stripping and composer routing', () {
    final act = activityFromEvent({
      'id': 'a1',
      'type': 'email',
      'status': 'delivered',
      'summary': 'Welcome email',
      'recipient': 'ada@example.com',
    });
    expect(activityIconName(act.type), 'mail');
    expect(activitySummaryLine(act), 'Welcome email → ada@example.com');
    expect(filterActivitiesByType([act], ActivityType.sms), isEmpty);

    // Auto-commit state machine
    expect(resolveAutoCommitSeconds(null), defaultAutoCommitSeconds);
    expect(resolveAutoCommitSeconds(0), 0);
    var s = autoCommitReducer(autoCommitDisabled, const AutoCommitHydrate(5));
    expect(isAutoCommitEnabled(s), isTrue);
    expect(isAutoCommitArmed(s), isFalse); // hydrated paused!
    s = autoCommitReducer(s, const AutoCommitReset());
    expect(s.remaining, 5);
    expect(isAutoCommitCountdownVisible(s), isFalse);
    s = autoCommitReducer(s, const AutoCommitTick());
    s = autoCommitReducer(s, const AutoCommitTick());
    expect(s.remaining, 3);
    expect(isAutoCommitCountdownVisible(s), isTrue);
    expect(formatAutoCommitBadge(s), '3s');
    s = autoCommitReducer(s, const AutoCommitTick());
    s = autoCommitReducer(s, const AutoCommitTick());
    s = autoCommitReducer(s, const AutoCommitTick());
    expect(isAutoCommitDue(s), isTrue);
    s = autoCommitReducer(s, const AutoCommitFired());
    expect(isAutoCommitArmed(s), isFalse);
    expect(parseAutoCommitCommand('/autocommit 15'), (seconds: 15));
    expect(parseAutoCommitCommand('/autocommit'), (seconds: null));

    expect(
      stripCommitCoauthorTrailer(
        'feat: add search\n\nCo-authored-by: Bot <bot@example.com>',
      ),
      'feat: add search',
    );

    final route = routeComposerSubmit('/explain lib/main.dart');
    expect(route.kind, ComposerSubmitKind.slashCommand);
    expect(route.commandId, 'explain');
    expect(route.args, 'lib/main.dart');
    expect(wrapIndex(0, -1, 3), 2);
    expect(rankFileMentionEntries(['a.dart', 'lib/app.dart'], 'app'), [
      'lib/app.dart',
    ]);
  });

  test('cost totals, effort parsing and model mode locking, formatting and help text generation', () {
    const usage = ChatUsageTokens(
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadInputTokens: 4800,
      cacheCreationInputTokens: 500,
    );
    expect(cachedPromptTokens(usage), 5300);
    expect(totalPromptTokens(usage), 6500);
    expect(formatTokenTotal(1250000), '1.3M');
    expect(formatTokenTotal(6500), '6.5K');

    final effortCmd = parseEffortCommand('/effort --plan xhigh');
    expect(effortCmd, isA<EffortSetCommand>());
    expect((effortCmd as EffortSetCommand).mode, EffortMode.plan);
    expect(effortCmd.arg, 'xhigh');
    expect(resolveEffortArg('XHIGH', ['low', 'high', 'xhigh']), 'xhigh');
    expect(effortPickerVisibleOptions('/effort xh', ['low', 'high', 'xhigh']), [
      'xhigh',
    ]);

    final freeModel = AppModelDefinition({
      'id': 'free-1',
      'provider': 'google',
      'label': 'Free Model',
      'contextWindow': 128000,
      'maxOutputTokens': 8192,
      'freeTier': true,
    });
    final proModel = AppModelDefinition({
      'id': 'pro-1',
      'provider': 'openai',
      'label': 'Pro Model',
      'contextWindow': 256000,
      'maxOutputTokens': 16384,
      'freeTier': false,
      'supportsThinking': true,
      'thinkingConfigurable': true,
      'supportedEffortLevels': ['low', 'medium', 'high'],
    });
    expect(modelsSupportingEffort([freeModel, proModel]), [proModel]);
    expect(parseModelModeCommand('/model --plan pro'), (
      mode: ModelMode.plan,
      query: 'pro',
    ));
    expect(modeSettingKey(ModelMode.compact), 'compactModel');
    expect(
      effectiveModeModelId(
        const ChatProjectSettings(planModel: 'pro-1'),
        [freeModel, proModel],
        ModelMode.plan,
        isFreeTier: true,
        fallback: 'free-1',
      ),
      'free-1',
    );
    expect(resolveModelQuery([freeModel, proModel], 'pro-1')?.id, 'pro-1');

    expect(formatByteSize(1536), '2KB');
    expect(formatThinkingDuration(500), 'Thought briefly');
    expect(formatThinkingDuration(5000), 'Thought for 5 seconds');
    expect(buildHelpText(), contains('Getting Started'));
  });

  test('report payloads, script flags and validation, share roles and URLs, skills discovery and relevance', () async {
    expect(parseReportCommand('/bug crash on load'), (title: 'crash on load'));
    const form = ReportFormState(
      title: ' Crash ',
      description: ' Fails ',
      steps: '  ',
    );
    expect(isReportFormValid(form), isTrue);
    final payload = buildReportPayload(
      form,
      clientInfo: collectClientInfo(appVersion: '2.0.0', theme: 'dark'),
    );
    expect(payload.containsKey('steps'), isFalse);
    expect((payload['clientInfo'] as Map)['appVersion'], '2.0.0');
    expect(
      formatReportConfirmation(
        const ReportResult(ok: true, url: 'https://gh/1'),
      ).key,
      'ide.chat.report.submittedWithLink',
    );

    // Scripts
    expect(normalizeScriptName('Run Tests.sh'), 'run-tests');
    final runCmd = parseRunCommand('/run deploy --env=prod --msg "ship it"');
    expect(runCmd?.name, 'deploy');
    expect(runCmd?.params, {'env': 'prod', 'msg': 'ship it'});
    final script = const ScriptInfo(
      name: 'deploy',
      description: 'Deploy app',
      createdAt: '2026-01-01',
      params: [
        ScriptParam(
          name: 'env',
          type: 'string',
          description: 'Environment',
          required: true,
        ),
      ],
    );
    expect(missingRequiredParams(script, {}), hasLength(1));
    expect(missingRequiredParams(script, {'env': 'prod'}), isEmpty);
    expect(
      formatRunOutput(
        const ScriptRunResult(stdout: 'ok\n', stderr: '', exitCode: 0),
      ),
      'ok',
    );

    // Share
    expect(parseShareCommand('/share editor'), isA<ShareCreateCommand>());
    expect(parseShareCommand('/share bogus'), isA<ShareInvalidCommand>());
    expect(
      buildShareUrl(
        const ShareLinkResult(slug: 'abc', role: ShareRole.viewer),
        'https://molecule.dev/',
      ),
      'https://molecule.dev/share/abc',
    );

    // Skills
    expect(isSkillFile('/workspace/.agents/skills/auth/SKILL.md'), isTrue);
    expect(isSkillFile('.agents/skills/patterns/SKILL.md'), isFalse);
    expect(newSkillPath('Auth Setup!'), '.agents/skills/auth-setup/SKILL.md');
    final tmpl = buildNewSkillTemplate('Auth Setup');
    final parsed = parseSkillMeta('.agents/skills/auth-setup/SKILL.md', tmpl);
    expect(parsed.name, 'Auth Setup');
    final loaded = await loadProjectSkills(
      listFiles: () async => [
        '.agents/skills/auth-setup/SKILL.md',
        '.agents/skills/examples/SKILL.md',
      ],
      readFile: (_) async => tmpl,
    );
    expect(loaded, hasLength(1));
    expect(
      pickRelevantSkill(loaded, 'please configure auth setup')?.name,
      'Auth Setup',
    );
  });

  test('timestamps planning, tips gating, undo target collection, context history merging, avatar safety and tool-call helpers', () {
    const base = 1700000000000;
    final shown = planChatTimestamps(
      const [
        ChatTimestampSlot(id: '1', timestamp: base, alwaysShown: true),
        ChatTimestampSlot(id: '2', timestamp: base + 10000, alwaysShown: true),
        ChatTimestampSlot(
          id: '3',
          timestamp: base + 180000,
          alwaysShown: false,
        ),
      ],
      visible: false,
      nowMs: base + 200000,
    );
    expect(shown, {'1'}); // '2' collapses same minute, '3' hidden while off
    expect(
      parseTimestampsCommand('/timestamps on'),
      TimestampsCommandAction.on,
    );

    // Tips
    expect(
      shouldShowIdleTip((
        messageCount: 3,
        msSinceLastActivity: tipIdleMs,
        msSinceLastTip: tipCooldownMs,
      ), 0.2),
      isTrue,
    );
    expect(pickIdleTip(['mention'], 0.0).id, 'slash');

    // Undo targets: first write wins per file
    final msgs = [
      ChatMessage(
        'a1',
        'assistant',
        'done',
        timestamp: 1,
        toolCalls: [
          {
            'id': 'tc1',
            'name': 'edit_file',
            'input': {'path': 'lib/a.dart'},
            'fileDiff': {'original': 'v0', 'modified': 'v1'},
          },
          {
            'id': 'tc2',
            'name': 'edit_file',
            'input': {'path': 'lib/a.dart'},
            'fileDiff': {'original': 'v1', 'modified': 'v2'},
          },
        ],
      ),
    ];
    final undo = collectUndoTargets(msgs, const {});
    expect(undo.fileOriginals['lib/a.dart'], 'v0');
    expect(undo.tcIdsToUndo, ['tc1', 'tc2']);

    // Context history merge preserves actual over estimate
    final merged = mergeContextHistory(
      const [
        ContextUsageSample(
          requestId: 'r1',
          at: '2026-01-01T00:00:01Z',
          inputTokens: 1000,
          contextWindow: 10000,
          actualInputTokens: 1000,
        ),
      ],
      const [
        ContextUsageSample(
          requestId: 'r1',
          at: '2026-01-01T00:00:01Z',
          inputTokens: 900,
          contextWindow: 10000,
        ),
      ],
    );
    expect(merged.single.inputTokens, 1000);
    expect(contextCategoryLabel(ContextCategoryId.reasoning), 'Reasoning');

    // Avatar safety gate
    expect(hasRenderableAvatar('https://cdn.example.com/a.png'), isTrue);
    expect(hasRenderableAvatar('data:image/png;base64,abc'), isTrue);
    expect(hasRenderableAvatar('javascript:alert(1)'), isFalse);

    // Tool-call utilities
    expect(
      moleculeDocPath('@molecule/app-auth'),
      '/workspace/node_modules/@molecule/app-auth/README.md',
    );
    expect(moleculeDocPath('../escape'), isNull);
    expect(
      toolLabel('read_file', {
        'paths': ['src/', 'lib/a.dart', 'lib/b.dart'],
      }),
      'Read `a.dart`, `b.dart`',
    );
    expect(fileDiffStats('a\nb', 'a\nc\nd'), (added: 2, removed: 1));
  });

  test('tests card grouping, event projection, skip/failure messages, tests status bar and safe markdown link allowlist', () {
    const items = [
      TestItem(
        id: 'u1',
        file: 'test/a_test.dart',
        kind: TestKind.unit,
        workspace: '.',
      ),
      TestItem(
        id: 'e1',
        file: 'e2e/home.spec.ts',
        kind: TestKind.e2e,
        workspace: 'app',
      ),
    ];
    final groups = groupTests(items);
    expect(groups.first.kind, TestKind.e2e); // e2e leads!
    expect(groups.last.label, isNull); // root '.' has null label

    var run = applyTestRunEvent(
      emptyTestsRunState,
      const TestRunStartEvent(runId: 'r1', queued: ['e1', 'u1']),
    );
    expect(canSkipTestRun(run), isTrue);
    run = applyTestRunEvent(
      run,
      const TestRunResultEvent(
        'e1',
        TestResultEntry(
          status: TestStatus.failed,
          passed: 0,
          failed: 1,
          output: 'Assertion failed',
        ),
      ),
    );
    run = applyTestRunEvent(
      run,
      const TestRunResultEvent(
        'u1',
        TestResultEntry(status: TestStatus.passed, passed: 2),
      ),
    );
    run = applyTestRunEvent(
      run,
      const TestRunDoneEvent(outcome: TestRunOutcome.failed, durationMs: 420),
    );
    final summary = summariseTestsBar(run, items);
    expect(summary.tone, TestsBarTone.failing);
    expect(testsBarLabel(summary), '1 failing, 1 passing');
    expect(parseTestCommand('/tests all'), (runAll: true, query: ''));
    expect(parseTestsBarArg('off', true), isFalse);
    expect(
      buildTestFixMessage(failedTests(run, items), run.results),
      contains('e2e/home.spec.ts'),
    );

    // Safe link scheme allowlist
    expect(isSafeChatLinkUrl('/settings'), isTrue);
    expect(isSafeChatLinkUrl('https://molecule.dev'), isTrue);
    expect(isSafeChatLinkUrl('mailto:hi@molecule.dev'), isTrue);
    expect(isSafeChatLinkUrl('javascript:alert(1)'), isFalse);
    expect(isSafeChatLinkUrl('data:text/html,<script>'), isFalse);
  });

  test('IDE controllers: dictation, tests runner, preview recovery session, timestamps, tests bar, viewport, shortcuts, autocommit and overlays', () async {
    // Dictation controller
    final driver = _FakeVoiceDriver();
    final voice = DefaultVoice(driver);
    final finals = <String>[];
    final dictation = ChatDictationController(
      provider: voice,
      onFinalTranscript: finals.add,
    );
    dictation.start();
    expect(dictation.isListening, isTrue);
    driver.onTranscript?.call((
      transcript: 'hello',
      isFinal: false,
      confidence: 0.8,
    ));
    expect(dictation.interimTranscript, 'hello');
    driver.onTranscript?.call((
      transcript: 'hello world',
      isFinal: true,
      confidence: 0.99,
    ));
    expect(finals, ['hello world']);
    dictation.dispose();
    voice.dispose();

    // Tests controller
    var cancelled = false;
    final testsCtrl = ChatTestsController(
      listTests: () async => const [
        TestItem(id: 't1', file: 'test/a_test.dart', kind: TestKind.unit),
      ],
      runTestsFn: (ids, onEvent) {
        onEvent(TestRunStartEvent(runId: 'run-1', queued: ids));
        onEvent(
          const TestRunResultEvent(
            't1',
            TestResultEntry(status: TestStatus.passed, passed: 1),
          ),
        );
        onEvent(const TestRunDoneEvent(outcome: TestRunOutcome.passed));
        return TestRunHandle(cancel: () => cancelled = true);
      },
    );
    await testsCtrl.refresh();
    expect(testsCtrl.tests, hasLength(1));
    testsCtrl.runAll();
    expect(testsCtrl.completedOwnRunIds, ['run-1']);
    expect(testsCtrl.summary.tone, TestsBarTone.passing);
    testsCtrl.dispose();
    expect(cancelled, isFalse);

    // PreviewPanelSession bounded recovery
    final preview = IframePreviewProvider();
    preview.setUrl('https://preview.local/app');
    final session = PreviewPanelSession(preview);
    expect(isRawDocumentUrl('https://preview.local/data.json'), isTrue);
    expect(
      previewTargetOrigin('https://preview.local/app'),
      'https://preview.local',
    );
    session.setDevice(DeviceFrame.mobile);
    session.toggleOrientation();
    expect(session.orientation, PreviewOrientation.landscape);
    expect(session.reportBlankOrCrash(), isTrue);
    expect(session.reportBlankOrCrash(), isTrue);
    expect(
      session.reportBlankOrCrash(),
      isFalse,
    ); // capped at maxRecoveryCycles=2
    session.markHealthy();
    expect(session.canRecover, isTrue);
    session.dispose();
    preview.dispose();

    // Persisted visibility controllers + viewport + shortcuts + autocommit + overlays
    final storage = MemoryStorage();
    final prefs = PreferenceStore(resolve: () => storage);
    final tsCtrl = ChatTimestampsController(store: prefs);
    expect(tsCtrl.visible, isFalse);
    tsCtrl.toggle();
    expect(tsCtrl.visible, isTrue);
    tsCtrl.dispose();

    final barCtrl = TestsBarVisibilityController(store: prefs);
    expect(barCtrl.visible, isTrue);
    barCtrl.setVisible(false);
    expect(barCtrl.visible, isFalse);
    barCtrl.dispose();
    prefs.dispose();

    final vp = IdeViewportController(width: 1200);
    expect(vp.isNarrow, isFalse);
    vp.update(width: 600, coarsePointer: true);
    expect(vp.isNarrow, isTrue);
    expect(vp.isCoarsePointer, isTrue);
    vp.dispose();

    var triggered = 0;
    final sc = IdeKeyboardShortcutsController([
      IdeKeyboardShortcut(
        id: 'save',
        keys: 'mod+s',
        label: 'Save',
        handler: () => triggered++,
      ),
    ]);
    expect(sc.handleCombo('mod+s'), isTrue);
    expect(triggered, 1);
    sc.dispose();

    var commits = 0;
    final ac = AutoCommitController(
      initialSeconds: 1,
      onCommitDue: () => commits++,
      tickInterval: const Duration(milliseconds: 20),
    );
    ac.dispatch(const AutoCommitReset());
    ac.dispatch(const AutoCommitTick());
    expect(commits, 1);
    ac.dispose();

    final overlays = IdePanelOverlayController();
    overlays.open('tests', query: 'auth');
    expect(overlays.activeOverlay, 'tests');
    overlays.toggle('tests');
    expect(overlays.isOpen, isFalse);
    overlays.dispose();
  });
}
