import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'table card renders header and cells, loading and empty rows and isolates trailing actions',
    (tester) async {
      final tapped = <String>[];
      Future<void> render(List<int> rows, {bool loading = false}) =>
          tester.pumpWidget(
            host(
              ui.DataTableCard<int>(
                columns: [
                  ui.TableColumn(
                    'n',
                    const Text('Rank'),
                    (n) => Text('No. $n'),
                  ),
                ],
                rows: rows,
                rowKey: (n) => 'row$n',
                title: const Text('Standings'),
                titleAction: const Text('Filter'),
                loading: loading,
                emptyMessage: const Text('Empty'),
                onRowClick: (n) => tapped.add('row$n'),
              ),
            ),
          );
      await render([4], loading: true);
      expect(find.byType(LinearProgressIndicator), findsNWidgets(5));
      expect(find.text('No. 4'), findsNothing);
      await render([]);
      expect(find.text('Empty'), findsOneWidget);
      expect(
        tester.widget<ui.TableEmpty>(find.byType(ui.TableEmpty)).colSpan,
        1,
      );
      await render([4]);
      for (final text in ['Rank', 'Standings', 'Filter']) {
        expect(find.text(text), findsOneWidget);
      }
      await tester.tap(find.text('No. 4'));
      expect(tapped, ['row4']);
      await tester.pumpWidget(
        host(
          Column(
            children: [
              const ui.TableToolbar(
                left: Text('Left'),
                right: Text('Right'),
                below: Text('Below'),
              ),
              ui.RowWithActions(
                selected: true,
                onClick: () => tapped.add('body'),
                actions: TextButton(
                  onPressed: () => tapped.add('edit'),
                  child: const Text('Edit'),
                ),
                children: const [Text('Row')],
              ),
              const ui.TableFooter(right: Text('Page')),
            ],
          ),
        ),
      );
      await tester.tap(find.text('Edit'));
      await tester.tap(find.text('Row'));
      expect(tapped, ['row4', 'edit', 'body']);
      for (final text in ['Page', 'Below', 'Left', 'Right']) {
        expect(find.text(text), findsOneWidget);
      }
    },
  );
  testWidgets(
    'bulk toolbar hides on zero, positions above content and handles disabled, destructive and clear actions',
    (tester) async {
      final tapped = <String>[];
      Future<void> render(int count, ui.ToolbarPosition position) =>
          tester.pumpWidget(
            host(
              Stack(
                children: [
                  const SizedBox.expand(),
                  ui.BulkActionToolbar(
                    count: count,
                    position: position,
                    onClearSelection: () => tapped.add('clear'),
                    actions: [
                      ui.BulkAction(
                        'remove',
                        const Text('Remove'),
                        () => tapped.add('remove'),
                        destructive: true,
                      ),
                      ui.BulkAction(
                        'copy',
                        const Text('Copy'),
                        () => tapped.add('copy'),
                        disabled: true,
                      ),
                    ],
                  ),
                ],
              ),
            ),
          );
      await render(0, ui.ToolbarPosition.inline);
      expect(find.text('Clear'), findsNothing);
      await render(2, ui.ToolbarPosition.top);
      final top = tester.getCenter(find.text('2 selected')).dy;
      await tester.tap(find.text('Copy'));
      await tester.tap(find.text('Remove'));
      await tester.tap(find.text('Clear'));
      expect(tapped, ['remove', 'clear']);
      await render(2, ui.ToolbarPosition.bottom);
      expect(tester.getCenter(find.text('2 selected')).dy, greaterThan(top));
    },
  );
  testWidgets(
    'collapsible section distinguishes controlled expansion, actions, badges and show-more limits',
    (tester) async {
      final changes = <bool>[];
      Future<void> render(bool? expanded) => tester.pumpWidget(
        host(
          ui.CollapsibleSection(
            title: const Text('Details'),
            expanded: expanded,
            onExpandedChange: changes.add,
            badge: const Text('2'),
            actions: const Text('Actions'),
            child: const ui.ShowMore(
              initialCount: 1,
              children: [Text('One'), Text('Two')],
            ),
          ),
        ),
      );
      await render(false);
      await tester.tap(find.text('Details'));
      await tester.pumpAndSettle();
      expect(find.text('One'), findsNothing);
      expect(changes, [true]);
      await render(null);
      await tester.tap(find.text('Details'));
      await tester.pumpAndSettle();
      for (final text in ['One', '2', 'Actions']) {
        expect(find.text(text), findsOneWidget);
      }
      await tester.tap(find.text('Show 1 more'));
      await tester.pumpAndSettle();
      expect(find.text('Two'), findsOneWidget);
      await tester.tap(find.text('Show less'));
      await tester.pumpAndSettle();
      expect(find.text('Two'), findsNothing);
      await tester.tap(find.text('Details'));
      await tester.pumpAndSettle();
      expect(changes, [true, true, false]);
    },
  );
}
