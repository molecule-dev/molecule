import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' hide Tooltip;

void main() {
  test(
    'relative time uses the feature cutoffs, JS rounding and localized styles',
    () {
      String show(num seconds, [RelativeStyle style = RelativeStyle.compact]) =>
          formatRelativeTime(
            seconds * 1000,
            now: 0,
            style: style,
            locale: 'en',
          );
      for (final entry in {
        0: 'now',
        -1: '1s ago',
        59.5: 'in 1m',
        -90: '1m ago',
        3600: 'in 1h',
        86400: 'in 1d',
        604800: 'in 1w',
        2592000: 'in 1mo',
        31536000: 'in 1y',
      }.entries) {
        expect(show(entry.key), entry.value);
      }
      expect(show(-86400, RelativeStyle.long), 'yesterday');
      expect(show(7200, RelativeStyle.short), 'in 2 hr.');
      expect(show(7200, RelativeStyle.narrow), 'in 2h');
      expect(
        formatRelativeTime('1970-01-02T00:00:00Z', now: 0, locale: 'fr-FR'),
        'demain',
      );
      expect(formatRelativeTime('invalid'), '');
      expect(formatRelativeTime(double.nan), '');
      expect(formatRelativeTime(0, now: double.infinity), '');
    },
  );
  testWidgets(
    'relative time refreshes, stops on request and presents the absolute date',
    (tester) async {
      final start = DateTime(2026, 1, 1);
      var now = start;
      Widget clock(Duration refresh) => MaterialApp(
        home: RelativeTime(
          start,
          clock: () => now,
          titleLocale: 'en',
          refresh: refresh,
          style: RelativeStyle.compact,
        ),
      );
      const tick = Duration(minutes: 1);
      await tester.pumpWidget(clock(tick));
      expect(find.text('now'), findsOneWidget);
      expect(
        tester.widget<Tooltip>(find.byType(Tooltip)).message,
        contains('January 1, 2026'),
      );
      now = start.add(tick);
      await tester.pump(tick);
      expect(find.text('1m ago'), findsOneWidget);
      await tester.pumpWidget(clock(Duration.zero));
      now = start.add(tick * 2);
      await tester.pump(tick);
      expect(find.text('1m ago'), findsOneWidget);
      await tester.pumpWidget(clock(tick));
      expect(find.text('2m ago'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
