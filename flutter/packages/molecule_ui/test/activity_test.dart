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
    'activity feed orders actor, verb, target and metadata and handles empty and grouped feeds',
    (tester) async {
      const item = ui.Activity(
        'a',
        actor: Text('Ada'),
        verb: Text('joined'),
        target: Text('Team'),
        body: Text('Intro'),
        timestamp: Text('Today'),
        icon: Icon(Icons.person),
      );
      await tester.pumpWidget(
        host(
          const ui.ActivityFeed(
            items: [],
            emptyState: Text('Empty'),
            footer: Text('Footer'),
          ),
        ),
      );
      expect(find.text('Empty'), findsOneWidget);
      expect(find.text('Footer'), findsNothing);
      await tester.pumpWidget(
        host(const ui.ActivityFeed(items: [item], footer: Text('Footer'))),
      );
      for (final text in [
        'Ada',
        'joined',
        'Team',
        'Intro',
        'Today',
        'Footer',
      ]) {
        expect(find.text(text), findsOneWidget);
      }
      expect(
        tester.getCenter(find.text('Ada')).dx,
        lessThan(tester.getCenter(find.text('Team')).dx),
      );
      expect(find.byIcon(Icons.person), findsOneWidget);
      await tester.pumpWidget(
        host(
          const ui.ActivityFeedGroup(heading: Text('Latest'), items: [item]),
        ),
      );
      expect(find.text('Latest'), findsOneWidget);
      expect(find.byKey(const ValueKey('a')), findsOneWidget);
    },
  );
  testWidgets(
    'activity timeline maps custom and default tones and wraps events with metadata and actions',
    (tester) async {
      final tapped = <String>[];
      await tester.pumpWidget(
        host(
          ui.ActivityTimeline(
            events: const [
              ui.ActivityEvent(
                '1',
                'add',
                Text('Added'),
                meta: Text('Now'),
                footer: Text('Detail'),
                description: Text('Summary'),
              ),
              ui.ActivityEvent('2', 'other', Text('Review')),
            ],
            header: const Text('History'),
            footer: const Text('End'),
            toneByKind: const {'add': ui.ActivityTone(Icons.add)},
            rowWrapper: (e, child) =>
                InkWell(onTap: () => tapped.add(e.id), child: child),
          ),
        ),
      );
      for (final text in ['History', 'Now', 'Detail', 'Summary', 'End']) {
        expect(find.text(text), findsOneWidget);
      }
      expect(find.byIcon(Icons.add), findsOneWidget);
      expect(find.byIcon(Icons.event), findsOneWidget);
      await tester.tap(find.text('Review'));
      expect(tapped, ['2']);
    },
  );
  testWidgets(
    'achievement prioritizes earned date over progress, clamps progress and supports locked labels',
    (tester) async {
      Future<void> render(bool earned, bool progress) => tester.pumpWidget(
        host(
          ui.AchievementCard(
            name: const Text('First'),
            description: const Text('Award'),
            icon: const Icon(Icons.star),
            tier: const Text('Gold'),
            earned: earned,
            earnedAt: const Text('May'),
            lockedLabel: 'Pending',
            progress: progress ? (value: 6.0, max: 5.0) : null,
          ),
        ),
      );
      await render(false, false);
      expect(find.text('Pending'), findsOneWidget);
      await render(false, true);
      expect(
        tester
            .widget<LinearProgressIndicator>(
              find.byType(LinearProgressIndicator),
            )
            .value,
        1,
      );
      expect(find.text('May'), findsNothing);
      await render(true, true);
      expect(find.byType(LinearProgressIndicator), findsNothing);
      for (final text in ['First', 'Gold', 'Earned', 'May', 'Award']) {
        expect(find.text(text), findsOneWidget);
      }
    },
  );
}
