import 'package:flutter/services.dart';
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
    'action menu disables items, follows links and dismisses by escape or outside tap',
    (tester) async {
      final log = <String>[];
      await tester.pumpWidget(
        screen(
          ui.ActionMenu(
            onNavigate: log.add,
            items: [
              ui.ActionMenuItem(
                'blocked',
                const Text('Blocked'),
                onClick: () => log.add('bad'),
                disabled: true,
                divider: true,
              ),
              const ui.ActionMenuItem(
                'go',
                Text('View'),
                href: '/view',
                icon: Icon(Icons.link),
              ),
              ui.ActionMenuItem(
                'delete',
                const Text('Remove'),
                destructive: true,
                onClick: () => log.add('removed'),
              ),
            ],
          ),
        ),
      );
      Future<void> tap(Finder item) async {
        await tester.tap(item);
        await tester.pumpAndSettle();
      }

      Future<void> open() => tap(find.byTooltip('Actions'));
      await open();
      expect(find.byType(Divider), findsOneWidget);
      expect(
        tester
            .widget<MenuItemButton>(find.byKey(const ValueKey('blocked')))
            .onPressed,
        isNull,
      );
      await tap(find.text('View'));
      expect(find.text('View'), findsNothing);
      await open();
      await tap(find.text('Remove'));
      expect(log, ['/view', 'removed']);
      await open();
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.text('View'), findsNothing);
      await open();
      await tester.tapAt(const Offset(700, 500));
      await tester.pumpAndSettle();
      expect(find.text('View'), findsNothing);
    },
  );
  testWidgets(
    'floating action positions, tooltip toggles and link dispatch respect size',
    (tester) async {
      final events = <String>[];
      await tester.pumpWidget(
        screen(
          ui.FloatingActionButton(
            icon: const Icon(Icons.add),
            label: 'Add',
            position: ui.ActionPosition.topLeft,
            size: ui.ActionSize.small,
            onClick: () => events.add('add'),
          ),
        ),
      );
      final small = tester.getSize(find.byType(FloatingActionButton));
      expect(tester.getCenter(find.byIcon(Icons.add)).dx, lessThan(100));
      await tester.tap(find.byTooltip('Add'));
      await tester.pumpWidget(
        screen(
          ui.FloatingActionButton(
            icon: const Icon(Icons.add),
            label: 'Compose',
            showTooltip: false,
            href: '/write',
            onNavigate: events.add,
            size: ui.ActionSize.large,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        tester.getSize(find.byType(FloatingActionButton)).width,
        greaterThan(small.width),
      );
      expect(tester.getCenter(find.byIcon(Icons.add)).dx, greaterThan(600));
      expect(find.byTooltip('Compose'), findsNothing);
      await tester.tap(find.byIcon(Icons.add));
      expect(events, ['add', '/write']);
    },
  );
  testWidgets(
    'help action reveals a notification and dispatches help or navigation',
    (tester) async {
      final log = <String>[];
      await tester.pumpWidget(
        screen(
          ui.HelpButton(
            position: ui.ActionPosition.inline,
            hasNotification: true,
            onClick: () => log.add('tap'),
          ),
        ),
      );
      expect(tester.widget<Badge>(find.byType(Badge)).isLabelVisible, isTrue);
      await tester.tap(find.byTooltip('Help'));
      await tester.pumpWidget(
        screen(
          ui.HelpButton(
            label: 'Docs',
            icon: const Icon(Icons.book),
            href: '/docs',
            onNavigate: log.add,
          ),
        ),
      );
      expect(tester.widget<Badge>(find.byType(Badge)).isLabelVisible, isFalse);
      await tester.tap(find.byTooltip('Docs'));
      expect(log, ['tap', '/docs']);
    },
  );
  testWidgets(
    'section divider positions the label or collapses to a plain line',
    (tester) async {
      await tester.pumpWidget(screen(const ui.SectionDivider()));
      expect(find.byType(Divider), findsOneWidget);
      for (final alignment in [
        TextAlign.start,
        TextAlign.end,
        TextAlign.center,
      ]) {
        await tester.pumpWidget(
          screen(ui.SectionDivider(align: alignment, child: const Text('Or'))),
        );
        expect(
          find.byType(Divider),
          findsNWidgets(alignment == TextAlign.center ? 2 : 1),
        );
        final x = tester.getCenter(find.text('Or')).dx;
        if (alignment == TextAlign.start) expect(x, lessThan(100));
        if (alignment == TextAlign.end) expect(x, greaterThan(700));
      }
    },
  );
  testWidgets(
    'tab filter pins the default without duplicates, preserves zero counts and disabled state',
    (tester) async {
      final log = <String>[];
      await tester.pumpWidget(
        screen(
          ui.TabFilter(
            activeId: 'a',
            onChange: log.add,
            defaultTab: const ui.TabFilterItem('a', Text('All'), count: 0),
            tabs: const [
              ui.TabFilterItem('b', Text('New')),
              ui.TabFilterItem('a', Text('Duplicate')),
              ui.TabFilterItem('c', Text('Hidden'), disabled: true),
            ],
          ),
        ),
      );
      expect(find.text('Duplicate'), findsNothing);
      expect(find.text('0'), findsOneWidget);
      expect(
        tester.getCenter(find.text('All')).dx,
        lessThan(tester.getCenter(find.text('New')).dx),
      );
      await tester.tap(find.text('Hidden'));
      await tester.tap(find.text('New'));
      expect(log, ['b']);
    },
  );
  testWidgets(
    'filter bar patches controlled fields, retains multi input and unrelated range endpoints',
    (tester) async {
      ui.FilterValues values = {'date': (from: '2026-01-02', to: '2026-01-04')};
      await tester.pumpWidget(
        screen(
          StatefulBuilder(
            builder: (context, update) => ui.FilterBar(
              showLabels: true,
              values: values,
              onChange: (next) => update(() => values = next),
              onClear: () => update(() => values = {}),
              actions: const Text('Export'),
              fields: const [
                ui.FilterField('text', 'Search'),
                ui.FilterField('multi', 'Tags', type: ui.FilterType.multi),
                ui.FilterField(
                  'sort',
                  'Order',
                  type: ui.FilterType.select,
                  options: {'asc': 'Ascending', 'desc': 'Descending'},
                ),
                ui.FilterField(
                  'date',
                  'Created',
                  type: ui.FilterType.dateRange,
                ),
              ],
            ),
          ),
        ),
      );
      await tester.enterText(find.byType(TextField).first, 'word');
      await tester.pump();
      await tester.enterText(find.byType(TextField).at(1), 'a, , b, ');
      await tester.pump();
      expect(values['multi'], ['a', 'b']);
      await tester.tap(find.byType(DropdownButton<String>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Descending').last);
      await tester.pumpAndSettle();
      expect(values['sort'], 'desc');
      expect(values['text'], 'word');
      await tester.tap(find.byIcon(Icons.clear).first);
      await tester.pumpAndSettle();
      expect(values['date'], (from: null, to: '2026-01-04'));
      expect(find.text('Export'), findsOneWidget);
      await tester.tap(find.text('Clear filters'));
      await tester.pump();
      expect(values, isEmpty);
    },
  );
}
