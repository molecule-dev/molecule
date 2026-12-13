import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget _host(Widget child, {Translations? i18n, Size? size}) {
  Widget body = child;
  if (size != null) {
    body = Align(
      alignment: Alignment.topLeft,
      child: SizedBox(width: size.width, height: size.height, child: body),
    );
  }
  final app = MaterialApp(
    theme: MoleculeTheme.light(),
    home: Scaffold(body: body),
  );
  return i18n == null ? app : I18nScope(provider: i18n, child: app);
}

void main() {
  test('formSubmitErrorMessages extracts errors list, field maps, nested bodies and ignores transport status lines', () {
    expect(
      ui.formSubmitErrorMessages({
        'body': {
          'errors': ['Email taken', '', 'Weak password'],
        },
      }, 'Fallback'),
      ['Email taken', 'Weak password'],
    );
    expect(
      ui.formSubmitErrorMessages({
        'response': {
          'data': {
            'errors': {
              'email': ['is invalid', 'is required'],
              'name': 'too short',
            },
          },
        },
      }, 'Fallback'),
      ['email is invalid', 'email is required', 'name too short'],
    );
    expect(
      ui.formSubmitErrorMessages({
        'response': {
          'data': {'error': 'Invalid credentials'},
        },
        'message': 'Request failed with status 401.',
      }, 'Fallback'),
      ['Invalid credentials'],
    );
    // When response is present with empty body, NEVER leak transport message.
    expect(
      ui.formSubmitErrorMessages({
        'response': {'data': <String, Object?>{}},
        'message': 'Request failed with status 500.',
      }, 'Fallback'),
      ['Fallback'],
    );
    expect(
      ui.formSubmitErrorMessages({
        'data': {'message': 'Rate limited'},
      }, 'Fallback'),
      ['Rate limited'],
    );
    expect(ui.formSubmitErrorMessages('Direct error', 'Fallback'), [
      'Direct error',
    ]);
    expect(ui.formSubmitErrorMessages(null, 'Fallback'), ['Fallback']);
  });

  testWidgets(
    'FormKit, FormField, Label, FloatingInput and FileField handle submit errors, validation hints and file filtering',
    (tester) async {
      final pending = Completer<void>();
      final submitted = <Map<String, Object?>>[];

      await tester.pumpWidget(
        _host(
          SingleChildScrollView(
            child: ui.FormKit(
              onFormSubmit: (data) {
                submitted.add(data);
                return pending.future;
              },
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  const ui.FormField(
                    label: 'Email',
                    required: true,
                    hint: 'Work email only',
                    child: ui.FloatingInput(
                      placeholder: 'Email address',
                      defaultValue: 'ada@example.com',
                    ),
                  ),
                  const ui.FormField(
                    label: 'Username',
                    hint: 'Hidden by error',
                    error: 'Already taken',
                    child: Text('Control'),
                  ),
                  Builder(
                    builder: (context) => ui.Button(
                      label: 'Submit',
                      onPressed: () {
                        final scope = ui.MoleculeFormScope.maybeOf(context);
                        scope?.registerValue('email', 'ada@example.com');
                        scope?.submit();
                      },
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );

      expect(find.text('Email'), findsOneWidget);
      expect(find.text('*'), findsOneWidget);
      expect(find.text('Work email only'), findsOneWidget);
      expect(find.text('EMAIL ADDRESS'), findsOneWidget);
      expect(find.text('Already taken'), findsOneWidget);
      expect(find.text('Hidden by error'), findsNothing);

      await tester.tap(find.text('Submit'));
      await tester.pump();
      expect(submitted, [
        {'email': 'ada@example.com'},
      ]);

      pending.completeError({
        'response': {
          'data': {'error': 'Server refused submission'},
        },
        'message': 'Request failed with status 422',
      });
      await tester.pumpAndSettle();
      expect(find.text('Server refused submission'), findsOneWidget);

      // FileField filters accept, maxSize, multiple and rejectBatch.
      final accepted = <List<ui.PickedFileEntry>>[];
      final rejected = <List<ui.RejectedFileEntry>>[];
      await tester.pumpWidget(
        _host(
          ui.FileField(
            accept: 'image/*,.pdf',
            maxSize: 1000,
            multiple: false,
            onPick: () => const [
              ui.PickedFileEntry(
                name: 'photo.png',
                size: 500,
                mimeType: 'image/png',
              ),
              ui.PickedFileEntry(
                name: 'notes.txt',
                size: 100,
                mimeType: 'text/plain',
              ),
              ui.PickedFileEntry(
                name: 'huge.pdf',
                size: 5000,
                mimeType: 'application/pdf',
              ),
              ui.PickedFileEntry(
                name: 'second.jpg',
                size: 200,
                mimeType: 'image/jpeg',
              ),
            ],
            onValueChange: accepted.add,
            onRejected: rejected.add,
            child: const Text('Choose file'),
          ),
        ),
      );
      await tester.tap(find.text('Choose file'));
      await tester.pumpAndSettle();
      expect(accepted.single.map((f) => f.name), ['photo.png']);
      expect(rejected.single.map((r) => (r.file.name, r.reason)).toList(), [
        ('notes.txt', ui.FileRejectReason.type),
        ('huge.pdf', ui.FileRejectReason.size),
        ('second.jpg', ui.FileRejectReason.multiple),
      ]);
    },
  );

  testWidgets(
    'ConfirmButton arms on first click, disarms on timer/Escape/outside tap, locks while pending and reports errors',
    (tester) async {
      var commits = 0;
      Completer<void>? pending;

      await tester.pumpWidget(
        _host(
          Column(
            children: [
              const Text('Outside'),
              ui.ConfirmButton(
                label: 'Delete',
                confirmLabel: 'Confirm delete?',
                pendingLabel: 'Deleting…',
                disarmSeconds: 2,
                onConfirm: () {
                  commits++;
                  pending = Completer<void>();
                  return pending!.future;
                },
              ),
            ],
          ),
        ),
      );

      // First tap arms without committing.
      await tester.tap(find.text('Delete'));
      await tester.pump();
      expect(commits, 0);
      expect(find.text('Confirm delete?'), findsOneWidget);

      // Auto-disarms after disarmSeconds.
      await tester.pump(const Duration(seconds: 3));
      expect(find.text('Delete'), findsOneWidget);

      // Arm again and disarm via outside tap.
      await tester.tap(find.text('Delete'));
      await tester.pump();
      expect(find.text('Confirm delete?'), findsOneWidget);
      await tester.tap(find.text('Outside'));
      await tester.pump();
      expect(find.text('Delete'), findsOneWidget);

      // Arm again and commit on second click; pending lock blocks third click.
      await tester.tap(find.text('Delete'));
      await tester.pump();
      await tester.tap(find.text('Confirm delete?'));
      await tester.pump();
      expect(commits, 1);
      expect(find.text('Deleting…'), findsOneWidget);
      await tester.tap(find.text('Deleting…'));
      expect(commits, 1);

      // Rejecting without onError renders inline live-region error alert.
      pending!.completeError(StateError('Cannot delete active item'));
      await tester.pumpAndSettle();
      expect(find.text('Delete'), findsOneWidget);
      expect(find.text('Cannot delete active item'), findsOneWidget);
    },
  );

  testWidgets(
    'PromptDialog passes raw untrimmed text, locks while pending, stays open on error and closes/resets on resolve',
    (tester) async {
      var open = true;
      var closes = 0;
      final received = <String>[];
      Completer<void>? submitter;

      await tester.pumpWidget(
        _host(
          StatefulBuilder(
            builder: (context, setState) => ui.PromptDialog(
              open: open,
              title: 'Rename board',
              description: 'Pick a clear name',
              initialValue: 'Initial',
              onClose: () {
                closes++;
                setState(() => open = false);
              },
              onSubmit: (value) {
                received.add(value);
                submitter = Completer<void>();
                return submitter!.future;
              },
            ),
          ),
        ),
      );

      expect(find.text('Rename board'), findsOneWidget);
      await tester.enterText(find.byType(TextField), '  Untrimmed Name  ');
      await tester.pump();

      await tester.tap(find.text('Confirm'));
      await tester.pump();
      expect(received, ['  Untrimmed Name  ']);

      // Pending locks input, buttons, and Escape close.
      expect(tester.widget<TextField>(find.byType(TextField)).enabled, isFalse);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pump();
      expect(closes, 0);

      // Rejecting keeps dialog open with user value intact.
      submitter!.completeError(StateError('Duplicate name'));
      await tester.pumpAndSettle();
      expect(open, isTrue);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller?.text,
        '  Untrimmed Name  ',
      );

      // Submitting via Enter and resolving closes the dialog.
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pump();
      submitter!.complete();
      await tester.pumpAndSettle();
      expect(closes, 1);
      expect(find.text('Rename board'), findsNothing);
    },
  );

  testWidgets(
    'OptimisticToggleButton flips immediately, serializes queued commits and rolls back on failure',
    (tester) async {
      final commits = <(bool, Completer<bool>)>[];
      final errors = <Object>[];

      await tester.pumpWidget(
        _host(
          ui.OptimisticToggleButton(
            value: false,
            activeLabel: 'Unstar',
            inactiveLabel: 'Star',
            onError: errors.add,
            commit: (desired) {
              final c = Completer<bool>();
              commits.add((desired, c));
              return c.future;
            },
          ),
        ),
      );

      expect(find.text('Star'), findsOneWidget);

      // First tap flips immediately to Unstar and starts commit(true).
      await tester.tap(find.text('Star'));
      await tester.pump();
      expect(find.text('Unstar'), findsOneWidget);
      expect(commits, hasLength(1));
      expect(commits.first.$1, isTrue);

      // Second tap while commit(true) is in flight flips back to Star and queues commit(false).
      await tester.tap(find.text('Unstar'));
      await tester.pump();
      expect(find.text('Star'), findsOneWidget);
      expect(commits, hasLength(1));

      // Resolving first commit automatically starts queued commit(false).
      commits[0].$2.complete(true);
      await tester.pump();
      expect(commits, hasLength(2));
      expect(commits[1].$1, isFalse);

      // Failing second commit rolls back to last confirmed value (true -> Unstar) and invokes onError.
      commits[1].$2.completeError(StateError('offline'));
      await tester.pumpAndSettle();
      expect(find.text('Unstar'), findsOneWidget);
      expect(errors, hasLength(1));
    },
  );

  testWidgets(
    'RichTranslationText renders portable rich nodes and plain-text fallback for LegacyMarkup',
    (tester) async {
      final diagnostics = <String>[];
      final portable = parseRichMessage(
        'welcome',
        '<h2>Heading</h2><p>Hello <strong>World</strong></p><ul><li>Item <strong>1</strong></li></ul>',
      );
      await tester.pumpWidget(
        _host(
          ui.RichTranslationText(
            nodes: portable,
            onLegacyDiagnostic: diagnostics.add,
          ),
        ),
      );
      expect(find.text('Heading'), findsOneWidget);
      expect(find.textContaining('Hello World'), findsOneWidget);
      expect(find.textContaining('Item 1'), findsOneWidget);
      expect(diagnostics, isEmpty);

      final legacy = parseRichMessage(
        'legacy',
        '<script>alert(1)</script>Hi {{name}}',
        values: {'name': '<b>Ada</b>'},
      );
      await tester.pumpWidget(
        _host(
          ui.RichTranslationText(
            nodes: legacy,
            onLegacyDiagnostic: diagnostics.add,
          ),
        ),
      );
      expect(diagnostics, hasLength(1));
      expect(
        find.text('<script>alert(1)</script>Hi &lt;b&gt;Ada&lt;/b&gt;'),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'ContainerBox, FlexBox, GridBox, SpacerBox and PageShell layout and toggle localized sidebar labels',
    (tester) async {
      final i18n = Translations(
        loader: (_) async => const {},
        primaryLocale: 'en',
        initialLocales: const [
          LocaleConfig(
            'en',
            translations: {
              'ui.pageShell.collapseSidebar': 'Collapse sidebar',
              'ui.pageShell.expandSidebar': 'Expand sidebar',
            },
          ),
          LocaleConfig(
            'fr',
            translations: {
              'ui.pageShell.collapseSidebar': 'Réduire la barre',
              'ui.pageShell.expandSidebar': 'Déplier la barre',
            },
          ),
        ],
      );

      var collapsed = false;
      await tester.pumpWidget(
        _host(
          StatefulBuilder(
            builder: (context, setState) => ui.PageShell(
              sidebarCollapsed: collapsed,
              onSidebarToggle: () => setState(() => collapsed = !collapsed),
              sidebar: const Text('Nav'),
              topbar: const Text('Header'),
              child: const ui.LayoutContainer(
                maxWidth: ui.ContainerWidth.md,
                child: Column(
                  children: [
                    ui.FlexBox(
                      gapSize: ui.ControlSize.sm,
                      children: [
                        Text('A'),
                        ui.SpacerBox(horizontal: true),
                        Text('B'),
                      ],
                    ),
                    ui.GridBox(
                      columns: 2,
                      gapSize: ui.ControlSize.sm,
                      children: [Text('Cell 1'), Text('Cell 2')],
                    ),
                  ],
                ),
              ),
            ),
          ),
          i18n: i18n,
        ),
      );

      expect(find.byTooltip('Collapse sidebar'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('page-shell-sidebar-toggle')));
      await tester.pump();
      expect(find.byTooltip('Expand sidebar'), findsOneWidget);

      await i18n.setLocale('fr');
      await tester.pump();
      expect(find.byTooltip('Déplier la barre'), findsOneWidget);
    },
  );

  testWidgets(
    'ResponsiveAppShell mounts sidebar on desktop and interactive drawer on mobile, with PanelCloseScope',
    (tester) async {
      expect(ui.isDesktopWidth(768), isTrue);
      expect(ui.isDesktopWidth(767), isFalse);

      Widget shellFor(Size size, {Object routeKey = '/'}) => _host(
        ui.ResponsiveAppShell(
          routeKey: routeKey,
          topBar: const ui.ResponsiveAppShellTopBar(brand: Text('App')),
          sidebar: const ui.ResponsiveAppShellSidebar(
            child: Text('Desktop Nav'),
          ),
          drawer: ui.ResponsiveAppShellDrawer(
            child: Builder(
              builder: (context) => TextButton(
                onPressed: ui.PanelCloseScope.of(context),
                child: const Text('Close From Inside'),
              ),
            ),
          ),
          content: const ui.ResponsiveAppShellContent(
            child: Text('Main Content'),
          ),
        ),
        size: size,
      );

      // Desktop mounts Sidebar only, no mobile menu trigger.
      tester.view.physicalSize = const Size(1024, 700);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(shellFor(const Size(1024, 700)));
      expect(find.text('Desktop Nav'), findsOneWidget);
      expect(find.byKey(const ValueKey('shell-drawer-open')), findsNothing);

      // Mobile hides Sidebar and shows menu trigger opening Drawer with PanelCloseScope.
      tester.view.physicalSize = const Size(400, 700);
      await tester.pumpWidget(shellFor(const Size(400, 700)));
      expect(find.text('Desktop Nav'), findsNothing);
      expect(find.byKey(const ValueKey('shell-drawer-open')), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('shell-drawer-open')));
      await tester.pumpAndSettle();
      expect(find.text('Close From Inside'), findsOneWidget);

      await tester.tap(find.text('Close From Inside'));
      await tester.pumpAndSettle();
      expect(find.text('Close From Inside'), findsNothing);

      // Route change closes an open drawer automatically.
      await tester.tap(find.byKey(const ValueKey('shell-drawer-open')));
      await tester.pumpAndSettle();
      expect(find.text('Close From Inside'), findsOneWidget);
      await tester.pumpWidget(
        shellFor(const Size(400, 700), routeKey: '/next'),
      );
      await tester.pumpAndSettle();
      expect(find.text('Close From Inside'), findsNothing);
    },
  );

  testWidgets(
    'PanelCloseScope no-op default, SidebarUserCard auth fallback and UserMenuPopover dismiss flows work',
    (tester) async {
      // PanelCloseScope.of outside a scope is a safe no-op.
      await tester.pumpWidget(
        _host(
          Builder(
            builder: (context) => TextButton(
              onPressed: ui.PanelCloseScope.of(context),
              child: const Text('Standalone'),
            ),
          ),
        ),
      );
      await tester.tap(find.text('Standalone'));

      // SidebarUserCard auth fallback chain: email fallback when name is omitted, opens drawer with PanelCloseScope.
      await tester.pumpWidget(
        _host(
          ui.SidebarUserCard(
            authUser: const ui.AccountUserIdentity(
              email: 'jane.doe@example.com',
            ),
            child: Builder(
              builder: (context) => TextButton(
                onPressed: ui.PanelCloseScope.of(context),
                child: const Text('Dismiss Drawer'),
              ),
            ),
          ),
        ),
      );
      expect(find.text('JD'), findsOneWidget);
      expect(find.text('jane.doe@example.com'), findsWidgets);

      await tester.tap(find.byKey(const ValueKey('sidebar-user-card')));
      await tester.pumpAndSettle();
      expect(find.text('Dismiss Drawer'), findsOneWidget);
      await tester.tap(find.text('Dismiss Drawer'));
      await tester.pumpAndSettle();
      expect(find.text('Dismiss Drawer'), findsNothing);

      // UserMenuPopover opens panel, dismisses on Escape / outside tap / SignOut.
      var signedOut = 0;
      await tester.pumpWidget(
        _host(
          Column(
            children: [
              const Text('Outside Area'),
              ui.UserMenuPopover(
                authUser: const ui.AccountUserIdentity(
                  name: 'Grace Hopper',
                  email: 'grace@navy.mil',
                ),
                onSignOut: () async {
                  signedOut++;
                  throw StateError('network hiccup');
                },
                child: const Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    ui.UserMenuPopoverTrigger(),
                    ui.UserMenuPopoverPanel(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text('Datasets'),
                          ui.UserMenuPopoverSignOut(),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      );

      expect(find.text('GH'), findsOneWidget);
      expect(find.text('Datasets'), findsNothing);

      await tester.tap(find.byKey(const ValueKey('user-menu')));
      await tester.pumpAndSettle();
      expect(find.text('Datasets'), findsOneWidget);

      // Outside tap dismisses panel.
      await tester.tap(find.text('Outside Area'));
      await tester.pumpAndSettle();
      expect(find.text('Datasets'), findsNothing);

      // Reopen and sign out (swallows logout error without crashing).
      await tester.tap(find.byKey(const ValueKey('user-menu')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('user-menu-sign-out')));
      await tester.pumpAndSettle();
      expect(signedOut, 1);
      expect(find.text('Datasets'), findsNothing);
    },
  );
}
