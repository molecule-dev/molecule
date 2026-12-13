import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/src/ai.dart';
import 'package:molecule_providers/src/chat.dart';
import 'package:molecule_providers/src/chat_history.dart';
import 'package:molecule_providers/src/framework_bindings.dart';
import 'package:molecule_providers/src/ide/ide.dart';
import 'package:molecule_providers/src/ide_picker.dart';
import 'package:molecule_providers/src/live_preview.dart';
import 'package:molecule_providers/src/preferences.dart';
import 'package:molecule_providers/src/search_ui.dart';
import 'package:molecule_providers/src/workspace.dart';

class _StubChatProvider implements ChatProvider {
  final List<String> sent = [];
  @override
  Future<void> send(
    ChatTurn turn,
    AiListener emit, {
    bool resume = false,
    String? lastEventId,
  }) async {
    sent.add(turn.message);
    emit((type: 'delta', payload: {'content': 'Ack: ${turn.message}'}));
  }

  @override
  Future<void> sendSideMessage(ChatTurn turn, AiListener emit) async {}
  @override
  Future<void> queue(ChatTurn turn, AiListener emit) async {}
  @override
  Future<void> editQueued(
    String id,
    String message, {
    List<AiJson>? attachments,
  }) async {}
  @override
  Future<void> deleteQueued(String id) async {}
  @override
  void abort() {}
  @override
  Future<void> abortOnServer({
    String? conversationId,
    bool userInitiated = false,
  }) async {}
  @override
  Future<List<ChatMessage>> loadHistory() async => const [];
  @override
  Future<void> clearHistory() async {}
  @override
  bool get serverStreaming => false;
  @override
  AiJson get metadata => const {};
  @override
  String? get lastEventId => null;
}

void main() {
  testWidgets(
    'IdeWorkspaceLayout and ResizeHandle render visible panels, hide collapsed panels and persist drag resize',
    (tester) async {
      final ws = DefaultWorkspaceProvider();
      addTearDown(ws.dispose);

      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: SizedBox(
              width: 1000,
              height: 600,
              child: IdeWorkspaceLayout(
                provider: ws,
                children: const [
                  Center(child: Text('Chat Pane')),
                  Center(child: Text('Editor Pane')),
                  Center(child: Text('Preview Pane')),
                ],
              ),
            ),
          ),
        ),
      );
      expect(find.text('Chat Pane'), findsOneWidget);
      expect(find.text('Editor Pane'), findsOneWidget);
      expect(find.text('Preview Pane'), findsOneWidget);

      // Drag left resize handle +100px -> chat grows from 25% to 35%
      await tester.drag(
        find.byKey(const ValueKey('ide-resize-chat')),
        const Offset(100, 0),
      );
      await tester.pump();
      expect(ws.state.layout.sizes[PanelPosition.left]!.first, greaterThan(25));

      // Collapse preview panel
      ws.togglePanel('preview');
      await tester.pump();
      expect(find.text('Preview Pane'), findsNothing);
    },
  );

  testWidgets(
    'SidebarTabs, IdeTabBar, FileExplorer and IdeSearchPanel manage tabs, expandable tree persistence and text search',
    (tester) async {
      var activeSidebar = 'files';
      final selectedFiles = <String>[];
      final closedTabs = <String>[];
      final storage = MemoryStorage();
      final prefs = PreferenceStore(resolve: () => storage);
      final folders = ExplorerFolders('ide.files', preferences: prefs);
      addTearDown(() {
        folders.dispose();
        prefs.dispose();
      });

      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: Column(
              children: [
                SidebarTabs(
                  tabs: const [
                    SidebarTabItem(
                      id: 'files',
                      label: 'Files',
                      icon: Icons.folder,
                    ),
                    SidebarTabItem(
                      id: 'search',
                      label: 'Search',
                      icon: Icons.search,
                      badge: 2,
                    ),
                  ],
                  activeTabId: activeSidebar,
                  onSelect: (id) => activeSidebar = id,
                ),
                IdeTabBar(
                  tabs: const [
                    EditorTab(path: 'lib/main.dart', isDirty: true),
                    EditorTab(path: 'lib/app.dart', isPreview: true),
                  ],
                  activePath: 'lib/main.dart',
                  onSelect: (_) {},
                  onClose: closedTabs.add,
                ),
                SizedBox(
                  height: 160,
                  child: FileExplorer(
                    folders: folders,
                    onSelectFile: selectedFiles.add,
                    nodes: const [
                      FileTreeNode(
                        path: 'lib',
                        name: 'lib',
                        isDirectory: true,
                        children: [
                          FileTreeNode(
                            path: 'lib/main.dart',
                            name: 'main.dart',
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
                Expanded(
                  child: IdeSearchPanel(
                    onSearch:
                        (
                          q, {
                          required caseSensitive,
                          required useRegex,
                          required excludedDirs,
                        }) async => [
                          IdeSearchMatch(
                            path: 'lib/main.dart',
                            line: 12,
                            preview: 'match for $q',
                          ),
                        ],
                    onSelectMatch: (m) =>
                        selectedFiles.add('${m.path}:${m.line}'),
                  ),
                ),
              ],
            ),
          ),
        ),
      );

      await tester.tap(find.byKey(const ValueKey('sidebar-tab-search')));
      expect(activeSidebar, 'search');
      expect(find.text('●'), findsOneWidget);
      await tester.tap(
        find.byKey(const ValueKey('editor-tab-close-lib/app.dart')),
      );
      expect(closedTabs, ['lib/app.dart']);

      // Root folder is open by default; tap child file
      await tester.tap(find.byKey(const ValueKey('file-node-lib/main.dart')));
      expect(selectedFiles, ['lib/main.dart']);

      // Search panel finds and selects match
      await tester.enterText(find.byType(TextField), 'hello');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      await tester.tap(find.text('lib/main.dart:12'));
      expect(selectedFiles, ['lib/main.dart', 'lib/main.dart:12']);
    },
  );

  testWidgets(
    'QuickOpen, CommandPalette and KeyboardShortcutsPanel filter fuzzy results and format platform shortcut badges',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: KeyboardShortcutsPanel(
              isMac: true,
              shortcuts: [
                IdeKeyboardShortcut(
                  id: 'quick',
                  keys: 'mod+p',
                  label: 'Quick Open',
                  category: 'Navigation',
                  handler: () {},
                ),
              ],
            ),
          ),
        ),
      );
      expect(find.text('Navigation'), findsOneWidget);
      expect(find.widgetWithText(Kbd, '⌘P'), findsOneWidget);

      // QuickOpen dialog
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: const Scaffold(
            body: QuickOpen(
              files: ['lib/main.dart', 'lib/auth.dart'],
              initialQuery: 'auth',
            ),
          ),
        ),
      );
      expect(find.text('auth.dart'), findsOneWidget);
      expect(find.text('main.dart'), findsNothing);

      // CommandPalette dialog
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: const Scaffold(body: CommandPalette(initialQuery: 'share')),
        ),
      );
      expect(find.text('/share'), findsOneWidget);
    },
  );

  testWidgets(
    'EditorPanel edits active file content, renders diff banner and dispatches Fix with AI',
    (tester) async {
      final editor = InMemoryEditorProvider();
      editor.openFile('lib/a.dart', content: 'int x = 1;');
      editor.openDiff(
        const EditorDiffTab(
          path: 'lib/a.dart',
          original: 'int x = 1;',
          modified: 'int x = 2;',
        ),
      );
      addTearDown(editor.dispose);
      final fixes = <EditorFixRequest>[];

      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: EditorPanel(provider: editor, onFixWithAI: fixes.add),
          ),
        ),
      );
      expect(find.textContaining('Diff: lib/a.dart'), findsOneWidget);
      await tester.tap(find.text('Fix with AI'));
      expect(fixes.single.path, 'lib/a.dart');

      await tester.enterText(find.byType(TextField), 'int x = 3;');
      await tester.pump();
      expect(editor.getContent('lib/a.dart'), 'int x = 3;');
      expect(editor.activeTab?.isDirty, isTrue);
    },
  );

  testWidgets(
    'PreviewPanel and DeviceFrameSelector switch device frames, enable rotate only for fixed frames and navigate history',
    (tester) async {
      final preview = IframePreviewProvider();
      preview.setUrl('https://preview.local');
      preview.recordNavigation('https://preview.local/settings');
      final session = PreviewPanelSession(preview);
      addTearDown(() {
        session.dispose();
        preview.dispose();
      });

      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(body: PreviewPanel(session: session)),
        ),
      );
      expect(find.text('https://preview.local/settings'), findsNWidgets(2));
      // Rotate is disabled for fluid 'none' frame
      final rotateBtn = tester.widget<IconButton>(
        find.byKey(const ValueKey('device-rotate')),
      );
      expect(rotateBtn.onPressed, isNull);

      // Select mobile -> rotate becomes enabled
      await tester.tap(find.byKey(const ValueKey('device-frame-mobile')));
      await tester.pump();
      expect(session.state.device, DeviceFrame.mobile);
      await tester.tap(find.byKey(const ValueKey('device-rotate')));
      await tester.pump();
      expect(session.orientation, PreviewOrientation.landscape);

      // Navigate back
      await tester.tap(find.byTooltip('Back'));
      await tester.pump();
      expect(session.state.currentUrl, 'https://preview.local');
    },
  );

  testWidgets(
    'ReportModal, ShareModal and ShareLinkManager validate reports, create share links and revoke active links',
    (tester) async {
      Map<String, Object?>? submitted;
      var closed = 0;
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: ReportModal(
              onSubmit: (payload) async {
                submitted = payload;
                return const ReportResult(ok: true, id: 'rep-1');
              },
              onClose: () => closed++,
            ),
          ),
        ),
      );
      // Submit disabled until both title and description are entered
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      final fields = find.byType(TextFormField);
      await tester.enterText(fields.at(0), 'Preview blank');
      await tester.enterText(fields.at(1), 'Shows white screen');
      await tester.pump();
      await tester.tap(find.text('Submit'));
      await tester.pumpAndSettle();
      expect(submitted?['title'], 'Preview blank');
      expect(closed, 1);

      // ShareModal + ShareLinkManager
      final revoked = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: Column(
              children: [
                ShareModal(
                  onCreateLink: (role) async =>
                      ShareLinkResult(slug: 'xyz', role: role),
                  onClose: () {},
                ),
                Expanded(
                  child: ShareLinkManager(
                    links: const [
                      ShareLinkResult(
                        id: 'l1',
                        slug: 'live1',
                        role: ShareRole.editor,
                      ),
                      ShareLinkResult(
                        id: 'l2',
                        slug: 'old',
                        role: ShareRole.viewer,
                        revokedAt: '2026-01-01',
                      ),
                    ],
                    onRevoke: (link) => revoked.add(link.slug),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
      await tester.tap(find.text('Create link'));
      await tester.pumpAndSettle();
      expect(find.text('https://molecule.dev/share/xyz'), findsOneWidget);
      expect(find.text('https://molecule.dev/share/live1'), findsOneWidget);
      expect(find.text('https://molecule.dev/share/old'), findsNothing);
      await tester.tap(find.text('Revoke'));
      expect(revoked, ['live1']);
    },
  );

  testWidgets(
    'ActivityCard, ToolCallCard, TestsCard, TestStatusBar and ChatPanel render interactive chat timeline, slash commands, file mentions, tool undo and test runs',
    (tester) async {
      final chatProvider = _StubChatProvider();
      resetChatBindingsForTests();
      final chat = ChatBinding(chatProvider, loadOnMount: false);
      final testsCtrl = ChatTestsController(
        listTests: () async => const [
          TestItem(
            id: 't1',
            file: 'test/login_test.dart',
            kind: TestKind.unit,
            title: 'Login flow',
          ),
        ],
        runTestsFn: (ids, onEvent) {
          onEvent(TestRunStartEvent(runId: 'r1', queued: ids));
          onEvent(
            const TestRunResultEvent(
              't1',
              TestResultEntry(
                status: TestStatus.failed,
                failed: 1,
                output: 'Expected 200',
              ),
            ),
          );
          onEvent(const TestRunDoneEvent(outcome: TestRunOutcome.failed));
          return TestRunHandle(cancel: () {});
        },
      );
      await testsCtrl.refresh();
      addTearDown(() {
        chat.dispose();
        testsCtrl.dispose();
        resetChatBindingsForTests();
      });

      final commandsTriggered = <String>[];
      final fixPrompts = <String>[];

      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: Column(
              children: [
                ActivityCard(
                  activity: activityFromEvent({
                    'type': 'email',
                    'status': 'captured',
                    'summary': 'Reset email',
                    'recipient': 'u@example.com',
                  }),
                ),
                TestsCard(controller: testsCtrl, onFixWithAI: fixPrompts.add),
                Expanded(
                  child: ChatPanel(
                    chat: chat,
                    projectFiles: const ['lib/main.dart', 'lib/auth.dart'],
                    testsController: testsCtrl,
                    contextUsage: const ContextUsageSample(
                      inputTokens: 2500,
                      contextWindow: 10000,
                    ),
                    onCommand: (id, args) => commandsTriggered.add('$id:$args'),
                  ),
                ),
              ],
            ),
          ),
        ),
      );

      expect(find.text('Reset email → u@example.com'), findsOneWidget);
      expect(find.text('25%'), findsOneWidget);

      // Run test -> failing -> Fix failures with AI
      await tester.tap(find.text('Run all'));
      await tester.pumpAndSettle();
      expect(find.text('1 failing, 0 passing'), findsOneWidget);
      await tester.tap(find.text('Fix failures with AI'));
      expect(fixPrompts.single, contains('test/login_test.dart'));

      // Slash command dispatch in ChatPanel
      final chatInput = find.byType(TextField).last;
      await tester.enterText(chatInput, '/help');
      await tester.pump();
      expect(find.text('/help'), findsWidgets);
      await tester.tap(find.byTooltip('Send'));
      await tester.pumpAndSettle();
      expect(commandsTriggered, ['help:']);

      // Normal message send
      await tester.enterText(chatInput, 'Build login');
      await tester.tap(find.byTooltip('Send'));
      await tester.pumpAndSettle();
      expect(find.text('Ack: Build login'), findsOneWidget);
    },
  );
}
