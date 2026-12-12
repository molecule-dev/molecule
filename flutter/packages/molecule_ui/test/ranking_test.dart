import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'reputation uses inclusive thresholds, abbreviated scores and custom labels',
    (tester) async {
      const thresholds = ReputationThresholds();
      expect(
        [99, 100, 500, 2000, 10000].map(thresholds.levelFor),
        ReputationLevel.values,
      );
      expect(formatScore(-12500), '-12.5k');
      expect(formatScore(3000000), '3m');
      expect(formatScore(double.infinity), '0');
      expect(formatScore(2.6), '3');
      await tester.pumpWidget(
        host(
          const ReputationBadge(
            15,
            thresholds: ReputationThresholds(contributor: 12),
            full: true,
          ),
        ),
      );
      expect(find.text('Contributor'), findsOneWidget);
      expect(find.text('Reputation'), findsOneWidget);
      expect(
        find.bySemanticsLabel('15 reputation, Contributor'),
        findsOneWidget,
      );
      await tester.pumpWidget(
        host(const ReputationBadge(15, level: ReputationLevel.legend)),
      );
      expect(find.text('Legend'), findsOneWidget);
      expect(find.text('Reputation'), findsNothing);
    },
  );
  testWidgets(
    'reputation shelf names badges and separates overflow activation',
    (tester) async {
      const badges = [
        EarnedBadge('a', 'Creator', description: 'Made a post', icon: 'C'),
        EarnedBadge('b', 'Winner', icon: 'W'),
      ];
      final tapped = <String?>[];
      await tester.pumpWidget(
        host(BadgeShelf(badges, limit: 1, onTap: (b) => tapped.add(b?.id))),
      );
      expect(find.bySemanticsLabel('Creator — Made a post'), findsOneWidget);
      await tester.longPress(find.text('C'));
      await tester.pumpAndSettle();
      expect(find.text('Creator — Made a post'), findsOneWidget);
      expect(find.bySemanticsLabel('Show 1 more badges'), findsOneWidget);
      expect(find.text('W'), findsNothing);
      await tester.tap(find.text('C'));
      await tester.tap(find.text('+1'));
      expect(tapped, ['a', null]);
      await tester.pumpWidget(host(const BadgeShelf(badges)));
      expect(find.byType(TextButton), findsNothing);
      expect(find.text('W'), findsOneWidget);
      await tester.pumpWidget(host(const BadgeShelf([])));
      expect(find.text('C'), findsNothing);
    },
  );
  testWidgets(
    'ranking row renders medals, score changes, identity and keyboard activation',
    (tester) async {
      var taps = 0;
      await tester.pumpWidget(
        host(
          Column(
            children: [
              for (int i = 1; i <= 4; i++)
                LeaderboardRow(
                  rank: i,
                  name: 'Person $i',
                  score: Text('${100 - i} pts'),
                  rankDelta: 2 - i,
                  subtitle: Text('Team $i'),
                  isMe: i == 1,
                  onTap: i == 1 ? () => taps++ : null,
                ),
            ],
          ),
        ),
      );
      for (final text in [
        '🥇',
        '🥈',
        '🥉',
        '#4',
        '▲ 1',
        '▼ 2',
        'Team 1',
        '99 pts',
      ]) {
        expect(find.text(text), findsOneWidget);
      }
      expect(find.text('▼ 0'), findsNothing);
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(taps, 1);
      await tester.tap(find.text('Person 1'));
      expect(taps, 2);
    },
  );
  testWidgets(
    'ranking list keeps header actions while scrolling and shows empty slot',
    (tester) async {
      var taps = 0;
      Widget list(int count) => host(
        LeaderboardList(
          title: const Text('Leaders'),
          actions: TextButton(
            onPressed: () => taps++,
            child: const Text('Filter'),
          ),
          emptyState: const Text('None'),
          children: List.generate(
            count,
            (i) => SizedBox(height: 100, child: Text('Player $i')),
          ),
        ),
      );
      await tester.pumpWidget(list(0));
      expect(find.text('None'), findsOneWidget);
      await tester.pumpWidget(list(40));
      expect(find.text('None'), findsNothing);
      await tester.scrollUntilVisible(find.text('Player 39'), 450);
      await tester.pumpAndSettle();
      expect(find.text('Leaders'), findsOneWidget);
      await tester.tap(find.text('Filter'));
      expect(taps, 1);
    },
  );
}
