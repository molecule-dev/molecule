import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget screen(Widget body) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: body),
);

void main() {
  testWidgets('adaptive selectors honor disabled options and mixed values', (
    tester,
  ) async {
    final changes = <Object?>[];
    await tester.pumpWidget(
      screen(
        Column(
          children: [
            ui.Checkbox(
              label: 'Terms',
              value: true,
              tristate: true,
              onChanged: changes.add,
            ),
            ui.Switch(label: 'Alerts', value: false, onChanged: changes.add),
            ui.RadioGroup<int>(
              label: 'Plan',
              options: const {1: 'Free', 2: 'Paid', 3: 'Soon'},
              value: 1,
              onChanged: changes.add,
              disabled: const {3},
            ),
          ],
        ),
      ),
    );
    for (final label in ['Terms', 'Alerts', 'Paid', 'Soon']) {
      await tester.tap(find.text(label));
      await tester.pumpAndSettle();
    }
    expect(changes, [null, true, 2]);
  });

  testWidgets(
    'single accordion collapses the prior panel and blocks disabled items',
    (tester) async {
      final changes = <Set<int>>[];
      await tester.pumpWidget(
        screen(
          ui.Accordion<int>(
            items: const [
              ui.AccordionItem(
                value: 1,
                header: Text('One'),
                child: Text('First'),
              ),
              ui.AccordionItem(
                value: 2,
                header: Text('Two'),
                child: Text('Second'),
              ),
              ui.AccordionItem(
                value: 3,
                header: Text('Three'),
                child: Text('Disabled'),
                disabled: true,
              ),
            ],
            onChanged: changes.add,
          ),
        ),
      );
      for (final label in ['One', 'Two', 'Three']) {
        await tester.tap(find.text(label));
        await tester.pumpAndSettle();
      }
      expect(changes, [
        {1},
        {2},
      ]);
      expect(find.text('First'), findsNothing);
      expect(find.text('Second'), findsOneWidget);
      expect(find.text('Disabled'), findsNothing);
      await tester.tap(find.text('Two'));
      await tester.pumpAndSettle();
      expect(changes.last, isEmpty);
      expect(find.text('Second'), findsNothing);
    },
  );

  testWidgets(
    'bounded pagination handles millions of results and first page limits',
    (tester) async {
      final visits = <int>[];
      Widget navigation(int page) => screen(
        ui.Pagination(page: page, totalPages: 1000000, onChanged: visits.add),
      );
      await tester.pumpWidget(navigation(30));
      expect(find.byType(TextButton), findsNWidgets(5));
      expect(find.text('…'), findsNWidgets(2));
      await tester.tap(find.byTooltip('Go to next page'));
      await tester.tap(find.text('29'));
      await tester.tap(find.byTooltip('Go to last page'));
      expect(visits, [31, 29, 1000000]);
      await tester.pumpWidget(navigation(1));
      await tester.tap(find.byTooltip('Go to previous page'));
      expect(visits, [31, 29, 1000000]);
    },
  );

  testWidgets(
    'feedback includes named avatar, progress and actionable empty state',
    (tester) async {
      var dismissed = false;
      await tester.pumpWidget(
        screen(
          Column(
            children: [
              const ui.Avatar(name: 'Ada Lovelace'),
              const ui.Spinner(value: 0.25),
              ui.Alert(
                message: 'Unavailable',
                onDismiss: () {
                  dismissed = true;
                },
              ),
              const ui.EmptyState(
                title: 'No records',
                description: 'Save one to see it here.',
              ),
            ],
          ),
        ),
      );
      expect(find.bySemanticsLabel('Ada Lovelace'), findsOneWidget);
      expect(find.text('AL'), findsOneWidget);
      expect(
        tester
            .widget<CircularProgressIndicator>(
              find.byType(CircularProgressIndicator),
            )
            .semanticsValue,
        '25%',
      );
      expect(find.text('No records'), findsOneWidget);
      await tester.tap(find.byTooltip('Dismiss'));
      expect(dismissed, isTrue);
    },
  );
}
