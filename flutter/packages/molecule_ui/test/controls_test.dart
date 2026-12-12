import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget page(Widget body, {PreferredSizeWidget? header}) => MaterialApp(
  theme: MoleculeTheme.dark(),
  home: Scaffold(appBar: header, body: body),
);

void main() {
  testWidgets('user menu exposes labeled settings and logout actions', (
    tester,
  ) async {
    final actions = <String>[];
    await tester.pumpWidget(
      page(
        const SizedBox(),
        header: ui.AppHeader(
          title: 'Home',
          actions: [
            ui.UserMenu(
              name: 'Alex',
              onSettings: () => actions.add('settings'),
              onSignOut: () => actions.add('logout'),
            ),
          ],
        ),
      ),
    );
    expect(find.text('Home'), findsOneWidget);
    for (final action in ['Settings', 'Sign out']) {
      await tester.tap(find.byTooltip('Open user menu'));
      await tester.pumpAndSettle();
      expect(find.text('Alex'), findsOneWidget);
      await tester.tap(find.text(action));
      await tester.pumpAndSettle();
    }
    expect(actions, ['settings', 'logout']);
  });

  testWidgets('confirmation, modal return value and toast are navigable', (
    tester,
  ) async {
    await tester.pumpWidget(
      page(
        Builder(
          builder: (context) => ui.Button(
            label: 'Open',
            onPressed: () async {
              final accepted = await ui.Dialog.confirm(
                context,
                title: 'Confirm',
                description: 'Continue?',
                confirmLabel: 'Yes',
              );
              if (!accepted || !context.mounted) return;
              final value = await ui.Modal.show<String>(
                context,
                (sheet) => ui.Button(
                  label: 'Done',
                  onPressed: () => Navigator.pop(sheet, 'Saved'),
                ),
              );
              if (context.mounted && value != null)
                ui.Toast.show(context, value);
            },
          ),
        ),
      ),
    );
    for (final action in ['Open', 'Cancel', 'Open', 'Yes', 'Done']) {
      await tester.tap(find.text(action));
      await tester.pumpAndSettle();
    }
    expect(find.text('Saved'), findsOneWidget);
  });

  testWidgets('table sort and row selection retain values across tabs', (
    tester,
  ) async {
    final actions = <Object>[];
    await tester.pumpWidget(
      page(
        ui.Tabs(
          onChanged: actions.add,
          pages: {
            'Summary': const Text('Overview'),
            'Data': ui.Table<String>(
              columns: {'Name': (name) => Text(name)},
              rows: const ['Alex', 'Blair'],
              onSelect: actions.add,
              onSort: (index, ascending) => actions.add((index, ascending)),
            ),
          },
        ),
      ),
    );
    await tester.tap(find.text('Data'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Name'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Blair'));
    expect(actions, [1, (0, true), 'Blair']);
  });

  testWidgets('select maps a localized label to its typed value', (
    tester,
  ) async {
    int? selected;
    await tester.pumpWidget(
      page(
        ui.Card(
          title: 'Options',
          child: ui.Select<int>(
            label: 'Count',
            options: const {1: 'One', 2: 'Two'},
            value: 1,
            onChanged: (value) => selected = value,
          ),
        ),
      ),
    );
    await tester.tap(find.text('One'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Two').last);
    await tester.pumpAndSettle();
    expect(selected, 2);
  });
}
