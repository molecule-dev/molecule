import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget screen(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);

void main() {
  testWidgets(
    'settings layout navigates controlled sections across responsive widths',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(1100, 700);
      addTearDown(tester.view.reset);
      String? selected;
      await tester.pumpWidget(
        screen(
          ui.SettingsLayout(
            header: const Text('Panel'),
            sidebar: ui.SettingsSidebar(
              items: const [
                (id: 'a', label: Text('Profile'), icon: Icon(Icons.person)),
                (id: 'b', label: Text('Billing'), icon: null),
              ],
              activeId: 'a',
              onSelect: (v) => selected = v,
              footer: const Text('Exit'),
            ),
            child: const ui.SettingsSection(
              title: Text('Title'),
              description: Text('Details'),
              footer: Text('End'),
              child: Text('Fields'),
            ),
          ),
        ),
      );
      expect(find.bySemanticsLabel('Settings'), findsOneWidget);
      expect(
        tester.widget<ListTile>(find.byType(ListTile).first).selected,
        isTrue,
      );
      expect(
        tester.getCenter(find.text('Billing')).dx,
        lessThan(tester.getCenter(find.text('Fields')).dx),
      );
      for (final s in ['Title', 'Details', 'End', 'Panel', 'Exit']) {
        expect(find.text(s), findsOneWidget);
      }
      await tester.tap(find.text('Billing'));
      expect(selected, 'b');
      tester.view.physicalSize = const Size(390, 700);
      await tester.pumpAndSettle();
      expect(
        tester.getCenter(find.text('Exit')).dy,
        lessThan(tester.getCenter(find.text('Fields')).dy),
      );
    },
  );
  testWidgets(
    'settings actions keep save visible, format status and gate callbacks independently',
    (tester) async {
      final log = <String>[];
      final now = DateTime.utc(2026);
      Future<void> render({
        bool loading = false,
        bool disabled = false,
        bool sticky = true,
      }) => tester.pumpWidget(
        screen(
          ui.SettingsLayout(
            sidebar: const SizedBox(),
            actions: ui.SettingsActionsBar(
              onSave: () => log.add('save'),
              onCancel: () => log.add('cancel'),
              loading: loading,
              disabled: disabled,
              sticky: sticky,
              savedAt: now.subtract(const Duration(minutes: 3)),
              clock: () => now,
              leading: const Text('Draft'),
              error: const Text('Check values'),
            ),
            child: const SizedBox(height: 1800),
          ),
        ),
      );
      await render();
      for (final s in ['Draft', 'Check values', 'Saved 3m ago']) {
        expect(find.text(s), findsOneWidget);
      }
      await tester.tap(find.text('Save changes'));
      await render(disabled: true);
      await tester.tap(find.text('Save changes'));
      await tester.tap(find.text('Cancel'));
      await render(loading: true);
      await tester.tap(find.text('Cancel'));
      await tester.tap(find.text('Saving…'));
      expect(log, ['save', 'cancel']);
      await render(sticky: false);
      expect(tester.getCenter(find.text('Save changes')).dy, greaterThan(600));
    },
  );
  testWidgets(
    'danger section supports additional content and blocks disabled and pending actions',
    (tester) async {
      int calls = 0;
      Future<void> render(bool disabled, bool loading) => tester.pumpWidget(
        screen(
          ui.DangerZoneSection(
            title: const Text('Close account'),
            description: const Text('Permanent'),
            actionLabel: const Text('Remove'),
            disabled: disabled,
            loading: loading,
            onAction: () => calls++,
            child: const Text('Backup'),
          ),
        ),
      );
      await render(true, false);
      expect(find.text('Backup'), findsOneWidget);
      await tester.tap(find.text('Remove'));
      await render(false, true);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      await render(false, false);
      await tester.tap(find.text('Remove'));
      expect(calls, 1);
    },
  );
  testWidgets(
    'danger confirmation remains under caller control and locks both buttons while busy',
    (tester) async {
      final events = <String>[];
      Future<void> render(bool loading) => tester.pumpWidget(
        screen(
          ui.ConfirmDialog(
            title: const Text('Proceed?'),
            description: const Text('Permanent'),
            destructive: true,
            loading: loading,
            onClose: () => events.add('close'),
            onConfirm: () => events.add('confirm'),
            child: const Text('Review'),
          ),
        ),
      );
      await render(false);
      expect(find.text('Review'), findsOneWidget);
      await tester.tap(find.text('Confirm'));
      await tester.pump();
      expect(find.text('Proceed?'), findsOneWidget);
      await tester.tap(find.text('Cancel'));
      await render(true);
      expect(
        tester.widget<TextButton>(find.byType(TextButton)).onPressed,
        isNull,
      );
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      expect(events, ['confirm', 'close']);
    },
  );
  testWidgets(
    'feature flag controls identify each environment and show percentage only for rollout flags',
    (tester) async {
      final changes = <(String, String, bool)>[];
      Future<void> render(ui.FlagType type) => tester.pumpWidget(
        screen(
          ui.FeatureFlagRow(
            flagKey: 'beta',
            name: const Text('Preview'),
            description: const Text('Optional'),
            type: type,
            environments: const [
              (
                id: 'dev',
                label: Text('Development'),
                enabled: true,
                rolloutPct: 20,
              ),
              (
                id: 'prod',
                label: Text('Production'),
                enabled: false,
                rolloutPct: null,
              ),
            ],
            onToggle: (a, b, c) => changes.add((a, b, c)),
          ),
        ),
      );
      await render(ui.FlagType.percentage);
      expect(find.text('20%'), findsOneWidget);
      expect(find.bySemanticsLabel('beta in prod'), findsOneWidget);
      await tester.tap(find.byType(Switch).first);
      await tester.tap(find.byType(Switch).last);
      expect(changes, [('beta', 'dev', false), ('beta', 'prod', true)]);
      for (final type in [
        ui.FlagType.boolean,
        ui.FlagType.string,
        ui.FlagType.multivariate,
      ]) {
        await render(type);
        expect(find.text('20%'), findsNothing);
        expect(
          find.text(type.name[0].toUpperCase() + type.name.substring(1)),
          findsOneWidget,
        );
      }
    },
  );
}
