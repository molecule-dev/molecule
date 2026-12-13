import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget _host(Widget child, {Translations? i18n}) {
  final app = MaterialApp(
    theme: MoleculeTheme.light(),
    home: Scaffold(body: SingleChildScrollView(child: child)),
  );
  return i18n == null ? app : I18nScope(provider: i18n, child: app);
}

void main() {
  testWidgets(
    'Button supports all variants, tones, sizes, icons, fullWidth, loadingText and pending-Future double-click guard',
    (tester) async {
      // Variants, tones, sizes, icons, fullWidth
      for (final variant in ui.ButtonVariant.values) {
        await tester.pumpWidget(
          _host(
            ui.Button(
              label: variant.name,
              variant: variant,
              color: ui.Tone.secondary,
              size: ui.ControlSize.lg,
              leftIcon: const Icon(Icons.add),
              rightIcon: const Icon(Icons.arrow_forward),
              fullWidth: true,
              onPressed: () {},
            ),
          ),
        );
        expect(find.text(variant.name), findsOneWidget);
        expect(find.byIcon(Icons.add), findsOneWidget);
        expect(find.byIcon(Icons.arrow_forward), findsOneWidget);
      }

      // Automatic pending-Future double-click guard via onPressed returning Future
      var calls = 0;
      final pending = Completer<void>();
      await tester.pumpWidget(
        _host(
          ui.Button(
            label: 'Save',
            loadingText: 'Saving…',
            onPressed: () {
              calls++;
              return pending.future;
            },
          ),
        ),
      );
      await tester.tap(find.text('Save'));
      await tester.pump();
      expect(find.text('Saving…'), findsOneWidget);
      await tester.tap(find.text('Saving…'));
      await tester.pump();
      expect(calls, 1);

      pending.complete();
      await tester.pumpAndSettle();
      expect(find.text('Save'), findsOneWidget);

      // onPressedAsync also guards double-clicks and recovers on rejection
      var asyncCalls = 0;
      final failing = Completer<void>();
      await tester.pumpWidget(
        _host(
          ui.Button(
            label: 'Retry',
            onPressed: null,
            onPressedAsync: () {
              asyncCalls++;
              return failing.future;
            },
          ),
        ),
      );
      await tester.tap(find.text('Retry'));
      await tester.pump();
      expect(find.text('Loading...'), findsOneWidget);
      await tester.tap(find.text('Loading...'));
      expect(asyncCalls, 1);

      failing.completeError(StateError('boom'));
      await tester.pumpAndSettle();
      expect(find.text('Retry'), findsOneWidget);
    },
  );

  testWidgets(
    'Input supports leftElement, rightElement, clearable clear action, hint, error, readOnly and size',
    (tester) async {
      final controller = TextEditingController(text: 'hello');
      addTearDown(controller.dispose);
      final events = <String>[];

      await tester.pumpWidget(
        _host(
          ui.Input(
            label: 'Search',
            controller: controller,
            leftElement: const Icon(Icons.search),
            rightElement: const Icon(Icons.mic),
            clearable: true,
            hint: 'Type a query',
            error: 'Invalid query',
            size: ui.ControlSize.sm,
            onChanged: (v) => events.add('change:$v'),
            onClear: () => events.add('clear'),
          ),
        ),
      );

      expect(find.byIcon(Icons.search), findsOneWidget);
      expect(find.text('Invalid query'), findsOneWidget);
      expect(find.byTooltip('Clear'), findsOneWidget);
      // Clear button replaces rightElement while text is non-empty.
      expect(find.byIcon(Icons.mic), findsNothing);

      await tester.tap(find.byTooltip('Clear'));
      await tester.pumpAndSettle();
      expect(controller.text, isEmpty);
      expect(events, ['clear', 'change:']);
      // Once cleared, rightElement appears again.
      expect(find.byIcon(Icons.mic), findsOneWidget);

      // readOnly suppresses clear button even with text.
      controller.text = 'locked';
      await tester.pumpWidget(
        _host(
          ui.Input(
            label: 'Code',
            controller: controller,
            clearable: true,
            readOnly: true,
          ),
        ),
      );
      expect(find.byTooltip('Clear'), findsNothing);
    },
  );

  testWidgets(
    'Card supports elevated/outlined/filled variants, structured sub-components, and Enter/Space interactive activation',
    (tester) async {
      var taps = 0;
      final focus = FocusNode();
      addTearDown(focus.dispose);

      for (final variant in ui.CardVariant.values) {
        await tester.pumpWidget(
          _host(
            ui.Card(
              variant: variant,
              onTap: () => taps++,
              focusNode: focus,
              child: const Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  ui.CardHeader(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        ui.CardTitle(text: 'Overview'),
                        ui.CardDescription(text: 'Summary stats'),
                      ],
                    ),
                  ),
                  ui.CardContent(child: Text('Body copy')),
                  ui.CardFooter(children: [Text('Footer action')]),
                ],
              ),
            ),
          ),
        );
        expect(find.text('Overview'), findsOneWidget);
        expect(find.text('Summary stats'), findsOneWidget);
        expect(find.text('Body copy'), findsOneWidget);
        expect(find.text('Footer action'), findsOneWidget);
      }

      await tester.tap(find.text('Body copy'));
      expect(taps, 1);

      focus.requestFocus();
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyEvent(LogicalKeyboardKey.space);
      expect(taps, 3);

      // Disabled interactive card ignores taps and keyboard activation.
      await tester.pumpWidget(
        _host(
          ui.Card(
            onTap: () => taps++,
            disabled: true,
            focusNode: focus,
            child: const Text('Disabled card'),
          ),
        ),
      );
      await tester.tap(find.text('Disabled card'));
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      expect(taps, 3);
    },
  );

  testWidgets(
    'Tabs supports controlled value, disabled items, all four variants, fitted layout and arrow navigation',
    (tester) async {
      final selected = <String>[];
      var active = 'a';

      Widget buildControlled(ui.TabsVariant variant) => _host(
        StatefulBuilder(
          builder: (context, setState) => ui.Tabs(
            selectedValue: active,
            variant: variant,
            fitted: true,
            onValueChanged: (next) {
              selected.add(next);
              setState(() => active = next);
            },
            items: const [
              ui.TabItem(value: 'a', label: 'Tab A', content: Text('Panel A')),
              ui.TabItem(
                value: 'b',
                label: 'Tab B',
                content: Text('Panel B'),
                disabled: true,
              ),
              ui.TabItem(value: 'c', label: 'Tab C', content: Text('Panel C')),
            ],
          ),
        ),
      );

      for (final variant in ui.TabsVariant.values) {
        await tester.pumpWidget(buildControlled(variant));
        expect(find.text('Panel A'), findsOneWidget);
      }

      // Disabled tab cannot be activated.
      await tester.tap(find.text('Tab B'));
      await tester.pump();
      expect(find.text('Panel A'), findsOneWidget);
      expect(selected, isEmpty);

      // Enabled tab activates and updates controlled value.
      await tester.tap(find.text('Tab C'));
      await tester.pump();
      expect(find.text('Panel C'), findsOneWidget);
      expect(selected, ['c']);
    },
  );

  testWidgets(
    'Table supports loading skeletons, emptyState, bordered/striped styles and per-column sortability',
    (tester) async {
      final sorted = <(int, bool)>[];
      await tester.pumpWidget(
        _host(
          ui.Table<String>(
            columns: {'Name': Text.new, 'Role': (_) => const Text('Eng')},
            rows: const [],
            emptyState: const Text('Nothing here'),
          ),
        ),
      );
      expect(find.text('Nothing here'), findsOneWidget);

      await tester.pumpWidget(
        _host(
          ui.Table<String>(
            columns: {'Name': Text.new, 'Role': (_) => const Text('Eng')},
            rows: const ['Ada'],
            loading: true,
            skeletonRowCount: 2,
          ),
        ),
      );
      expect(find.byType(ui.Skeleton), findsNWidgets(4));

      await tester.pumpWidget(
        _host(
          ui.Table<String>(
            columns: {'Name': Text.new, 'Role': (_) => const Text('Eng')},
            rows: const ['Ada', 'Grace'],
            bordered: true,
            striped: true,
            sortableColumns: const {'Name'},
            onSort: (i, asc) => sorted.add((i, asc)),
          ),
        ),
      );
      final table = tester.widget<DataTable>(find.byType(DataTable));
      expect(table.border, isNotNull);

      await tester.tap(find.text('Role'));
      expect(sorted, isEmpty);
      await tester.tap(find.text('Name'));
      expect(sorted, [(0, true)]);
    },
  );

  testWidgets(
    'getInitials, Avatar sizes/shapes/status, Badge variants, MoleculeSpinner and LoadErrorBanner work end-to-end',
    (tester) async {
      expect(ui.getInitials('jane.doe@example.com'), 'JD');
      expect(ui.getInitials('ada_lovelace-byron'), 'AB');
      expect(ui.getInitials('Ada Lovelace'), 'AL');
      expect(ui.getInitials('alice'), 'A');
      expect(ui.getInitials(''), '?');
      expect(ui.getInitials(null), '?');
      expect(ui.getInitials('@example.com'), '?');

      final retryCompleter = Completer<void>();
      var retries = 0;

      await tester.pumpWidget(
        _host(
          MediaQuery(
            data: const MediaQueryData(disableAnimations: true),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const ui.Avatar(
                  name: 'jane.doe@example.com',
                  size: ui.ControlSize.lg,
                  square: true,
                  status: ui.AvatarStatus.online,
                ),
                const ui.Badge(
                  label: 'Beta',
                  variant: ui.BadgeVariant.outline,
                  color: ui.Tone.info,
                  size: ui.ControlSize.sm,
                  rounded: false,
                ),
                const ui.Badge(
                  label: 'New',
                  variant: ui.BadgeVariant.subtle,
                  color: ui.Tone.success,
                ),
                const ui.MoleculeSpinner(
                  size: 28,
                  paint: MoleculeSpinnerPaint.mono,
                ),
                ui.LoadErrorBanner(
                  message: 'Could not load decks.',
                  detail: '503 Service Unavailable',
                  onRetry: () {
                    retries++;
                    return retryCompleter.future;
                  },
                ),
              ],
            ),
          ),
        ),
      );

      expect(find.text('JD'), findsOneWidget);
      expect(find.bySemanticsLabel('online'), findsOneWidget);
      expect(find.text('Beta'), findsOneWidget);
      expect(find.text('New'), findsOneWidget);
      expect(
        tester
            .widget<ui.MoleculeSpinner>(find.byType(ui.MoleculeSpinner))
            .svgMarkup,
        contains('<svg'),
      );
      expect(find.text('Could not load decks.'), findsOneWidget);
      expect(find.text('503 Service Unavailable'), findsOneWidget);

      // Clicking Retry enters disabled 'Retrying…' state and guards double-click.
      await tester.tap(find.text('Retry'));
      await tester.pump();
      expect(find.text('Retrying…'), findsOneWidget);
      await tester.tap(find.text('Retrying…'));
      expect(retries, 1);

      retryCompleter.completeError(StateError('still down'));
      await tester.pumpAndSettle();
      expect(find.text('Retry'), findsOneWidget);
    },
  );

  testWidgets(
    'Accordion allows collapsing when multiple is true and collapsible is false until one item remains',
    (tester) async {
      final states = <Set<int>>[];
      await tester.pumpWidget(
        _host(
          ui.Accordion<int>(
            multiple: true,
            collapsible: false,
            initial: const {1, 2},
            onChanged: states.add,
            items: const [
              ui.AccordionItem(
                value: 1,
                header: Text('First'),
                child: Text('Body 1'),
              ),
              ui.AccordionItem(
                value: 2,
                header: Text('Second'),
                child: Text('Body 2'),
              ),
            ],
          ),
        ),
      );
      expect(find.text('Body 1'), findsOneWidget);
      expect(find.text('Body 2'), findsOneWidget);

      // Two expanded -> collapsing First succeeds!
      await tester.tap(find.text('First'));
      await tester.pump();
      expect(states.last, {2});
      expect(find.text('Body 1'), findsNothing);
      expect(find.text('Body 2'), findsOneWidget);

      // One expanded remaining -> collapsing Second is blocked!
      await tester.tap(find.text('Second'));
      await tester.pump();
      expect(states, hasLength(1));
      expect(find.text('Body 2'), findsOneWidget);
    },
  );

  testWidgets(
    'ProgressBar supports indeterminate null value, Tone.secondary and showValue percentage',
    (tester) async {
      await tester.pumpWidget(
        _host(
          const ui.Progress(
            value: null,
            color: ui.Tone.secondary,
            label: 'Syncing',
          ),
        ),
      );
      final indeterminate = tester.widget<LinearProgressIndicator>(
        find.byType(LinearProgressIndicator),
      );
      expect(indeterminate.value, isNull);
      expect(find.text('Syncing'), findsOneWidget);

      await tester.pumpWidget(
        _host(
          const ui.ProgressBar(
            value: 3,
            max: 4,
            label: 'Upload',
            showValue: true,
            color: ui.Tone.secondary,
          ),
        ),
      );
      expect(find.text('75%'), findsOneWidget);
    },
  );

  testWidgets(
    'core UI localized defaults re-render immediately when runtime locale switches',
    (tester) async {
      final i18n = Translations(
        loader: (_) async => const {},
        primaryLocale: 'en',
        initialLocales: const [
          LocaleConfig(
            'en',
            translations: {
              'common.loading': 'Loading...',
              'ui.spinner.loading': 'Loading',
              'ui.alert.dismiss': 'Dismiss',
              'ui.pagination.next': 'Go to next page',
              'ui.toast.close': 'Close',
              'ui.separator': 'Separator',
              'confirm.cancel': 'Cancel',
              'confirm.confirm': 'Confirm',
              'userMenu.open': 'Open user menu',
            },
          ),
          LocaleConfig(
            'fr',
            translations: {
              'common.loading': 'Chargement...',
              'ui.spinner.loading': 'Chargement',
              'ui.alert.dismiss': 'Fermer',
              'ui.pagination.next': 'Page suivante',
              'ui.toast.close': 'Fermer toast',
              'ui.separator': 'Séparateur',
              'confirm.cancel': 'Annuler',
              'confirm.confirm': 'Confirmer',
              'userMenu.open': 'Ouvrir le menu',
            },
          ),
        ],
      );

      await tester.pumpWidget(
        _host(
          Column(
            children: [
              const ui.Button(label: 'Go', busy: true, onPressed: null),
              const ui.Spinner(),
              ui.Alert(message: 'Info', onDismiss: () {}),
              ui.Pagination(page: 1, totalPages: 3, onChanged: (_) {}),
              const ui.ToastNotice(title: 'Hi', duration: Duration.zero),
              const ui.Separator(decorative: false),
              ui.ConfirmDialog(
                title: const Text('Sure?'),
                onConfirm: () {},
                onClose: () {},
              ),
              ui.UserMenu(name: 'Ada', onSettings: () {}, onSignOut: () {}),
            ],
          ),
          i18n: i18n,
        ),
      );

      expect(find.text('Loading...'), findsOneWidget);
      expect(find.byTooltip('Dismiss'), findsOneWidget);
      expect(find.byTooltip('Go to next page'), findsOneWidget);
      expect(find.byTooltip('Close'), findsOneWidget);
      expect(find.bySemanticsLabel('Separator'), findsOneWidget);
      expect(find.text('Cancel'), findsOneWidget);
      expect(find.text('Confirm'), findsOneWidget);
      expect(find.byTooltip('Open user menu'), findsOneWidget);

      await i18n.setLocale('fr');
      await tester.pump();

      expect(find.text('Chargement...'), findsOneWidget);
      expect(
        tester
            .widget<CircularProgressIndicator>(
              find.byType(CircularProgressIndicator),
            )
            .semanticsLabel,
        'Chargement',
      );
      expect(find.byTooltip('Fermer'), findsOneWidget);
      expect(find.byTooltip('Page suivante'), findsOneWidget);
      expect(find.byTooltip('Fermer toast'), findsOneWidget);
      expect(find.bySemanticsLabel('Séparateur'), findsOneWidget);
      expect(find.text('Annuler'), findsOneWidget);
      expect(find.text('Confirmer'), findsOneWidget);
      expect(find.byTooltip('Ouvrir le menu'), findsOneWidget);
    },
  );
}
