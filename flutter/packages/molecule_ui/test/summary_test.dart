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
    'progress clamps value, handles zero max, labels track and composes card',
    (tester) async {
      LinearProgressIndicator track() =>
          tester.widget(find.byType(LinearProgressIndicator));
      await tester.pumpWidget(host(const ui.ProgressBar(value: 14, max: 0)));
      expect(track().value, 0);
      expect(track().semanticsLabel, 'Progress');
      await tester.pumpWidget(
        host(
          const ui.ProgressBar(
            value: 12,
            max: 6,
            label: 'Received',
            accessibleName: 'Total',
            size: ui.Scale.large,
          ),
        ),
      );
      expect(track().semanticsLabel, 'Total');
      expect(track().value, 1);
      expect(track().minHeight, 16);
      await tester.pumpWidget(
        host(const ui.ProgressBar(value: -1, label: 'Count')),
      );
      expect(track().semanticsLabel, 'Count');
      expect(track().value, 0);
      await tester.pumpWidget(
        host(
          const ui.ProgressCard(
            title: 'Goal',
            description: 'Weekly',
            value: 1,
            max: 4,
            valueLabel: '25%',
            icon: Icon(Icons.done),
            color: ui.Tone.success,
            child: Text('Details'),
          ),
        ),
      );
      expect(track().semanticsLabel, 'Goal');
      expect(track().value, .25);
      expect(
        track().color,
        MoleculeTheme.of(tester.element(find.byType(ui.ProgressCard)))
            .tone(tester.element(find.byType(ui.ProgressCard)), 'success'),
      );
      for (final label in ['Goal', 'Weekly', '25%', 'Details']) {
        expect(find.text(label), findsOneWidget);
      }
      expect(find.byIcon(Icons.done), findsOneWidget);
    },
  );
  testWidgets(
    'rating supports exact fractional fill and accessible interactive reviews',
    (tester) async {
      var rating = 0;
      var reviews = false;
      await tester.pumpWidget(
        host(const ui.RatingDisplay(value: 2.25, reviewCount: 8)),
      );
      expect(find.byType(IconButton), findsNothing);
      expect(find.text('(8)'), findsOneWidget);
      expect(
        tester
            .widgetList<Align>(find.byType(Align))
            .where((widget) => widget.child is Icon)
            .map((w) => w.widthFactor),
        [1, 1, .25, 0, 0],
      );
      await tester.pumpWidget(
        host(
          ui.RatingDisplay(
            value: 2.5,
            max: 4,
            onChange: (v) => rating = v,
            reviewCount: 10,
            onReviewsClick: () => reviews = true,
          ),
        ),
      );
      expect(find.byType(IconButton), findsNWidgets(4));
      await tester.tap(find.byTooltip('Rate 4 of 4'));
      await tester.tap(find.text('(10)'));
      expect(rating, 4);
      expect(reviews, isTrue);
    },
  );
  testWidgets(
    'breadcrumb makes only linked ancestors actionable and handles navigation',
    (tester) async {
      String? visited;
      await tester.pumpWidget(
        host(
          ui.Breadcrumb(
            items: const [
              ui.BreadcrumbItem(
                Text('Root'),
                to: '/home',
                icon: Icon(Icons.home),
              ),
              ui.BreadcrumbItem(Text('Section')),
              ui.BreadcrumbItem(Text('Current'), to: '/current'),
            ],
            separator: const Text('/'),
            onNavigate: (to) => visited = to,
          ),
        ),
      );
      expect(find.text('/'), findsNWidgets(2));
      expect(find.byIcon(Icons.home), findsOneWidget);
      expect(find.byType(TextButton), findsOneWidget);
      await tester.tap(find.text('Root'));
      expect(visited, '/home');
      await tester.tap(find.text('Current'));
      expect(visited, '/home');
      await tester.pumpWidget(host(const ui.Breadcrumb(items: [])));
      expect(find.byType(TextButton), findsNothing);
    },
  );
  testWidgets(
    'empty state and call to action support optional content, action and layout',
    (tester) async {
      var callbacks = 0;
      final action = FilledButton(
        onPressed: () => callbacks++,
        child: const Text('Add'),
      );
      await tester.pumpWidget(
        host(
          ui.EmptyState(
            title: 'Library',
            description: 'No books',
            icon: Icons.book,
            action: action,
          ),
        ),
      );
      expect(find.text('No books'), findsOneWidget);
      expect(find.byIcon(Icons.book), findsOneWidget);
      await tester.tap(find.text('Add'));
      for (final direction in Axis.values) {
        await tester.pumpWidget(
          host(
            ui.CtaCard(
              direction: direction,
              title: const Text('Library'),
              eyebrow: const Text('Try'),
              description: const Text('Books'),
              media: const Icon(Icons.book),
              action: action,
            ),
          ),
        );
        expect(tester.widget<Flex>(find.byType(Flex)).direction, direction);
        expect(find.text('Books'), findsOneWidget);
        expect(find.text('Try'), findsOneWidget);
        await tester.tap(find.text('Add'));
      }
      expect(callbacks, 3);
    },
  );
}
