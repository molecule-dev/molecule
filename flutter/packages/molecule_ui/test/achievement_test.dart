import 'package:flutter_svg/flutter_svg.dart';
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
    'loyalty levels clamp progress, localize next tier and suppress invalid bars',
    (tester) async {
      expect(tierProgress(-1, 20), 0);
      expect(tierProgress(null, 20), 0);
      expect(tierProgress(21, 20), 1);
      expect(tierProgress(2, 0), 0);
      for (final tier in LoyaltyTier.values) {
        await tester.pumpWidget(
          host(LoyaltyTierBadge(tier, points: 20, nextTierThreshold: 80)),
        );
        expect(find.text(tier.label), findsOneWidget);
        expect(
          tester.widget<CircleAvatar>(find.byType(CircleAvatar)).radius,
          28,
        );
        if (tier == LoyaltyTier.platinum) {
          expect(find.text('Top tier reached'), findsOneWidget);
          expect(find.byType(LinearProgressIndicator), findsNothing);
        } else {
          expect(find.text('60 to ${tier.next!.label}'), findsOneWidget);
          final bar = tester.widget<LinearProgressIndicator>(
            find.byType(LinearProgressIndicator),
          );
          expect(bar.value, .25);
          expect(bar.semanticsLabel, 'Progress to ${tier.next!.label}');
        }
      }
      await tester.pumpWidget(
        host(
          const LoyaltyTierBadge(
            LoyaltyTier.silver,
            tierLabel: 'Plus',
            nextTierLabel: 'Pro',
            points: 140,
            nextTierThreshold: 80,
            size: AchievementSize.lg,
          ),
        ),
      );
      expect(find.text('Plus'), findsOneWidget);
      expect(find.text('0 to Pro'), findsOneWidget);
      expect(tester.widget<CircleAvatar>(find.byType(CircleAvatar)).radius, 40);
      await tester.pumpWidget(
        host(
          const LoyaltyTierBadge(
            LoyaltyTier.bronze,
            points: 40,
            nextTierThreshold: 0,
          ),
        ),
      );
      expect(find.byType(LinearProgressIndicator), findsNothing);
    },
  );
  testWidgets(
    'muscle badges render every synced highlight and custom sizes, label and accent',
    (tester) async {
      final glyphs = <Object>{};
      for (final group in MuscleGroup.values) {
        await tester.pumpWidget(host(MuscleGroupBadge(group)));
        await tester.pumpAndSettle();
        expect(
          find.bySemanticsLabel('${group.fallback} muscle group'),
          findsOneWidget,
        );
        expect(find.text(group.fallback), findsOneWidget);
        final picture = tester.widget<SvgPicture>(find.byType(SvgPicture));
        expect(picture.width, 48);
        glyphs.add(picture.bytesLoader);
        expect(tester.takeException(), isNull);
      }
      expect(glyphs.length, 12);
      await tester.pumpWidget(
        host(
          const MuscleGroupBadge(
            MuscleGroup.chest,
            label: 'Pecs',
            size: AchievementSize.sm,
            compact: true,
            accentColor: Colors.teal,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Pecs'), findsOneWidget);
      expect(tester.widget<SvgPicture>(find.byType(SvgPicture)).width, 32);
      final decoration =
          tester
                  .widget<Container>(
                    find
                        .descendant(
                          of: find.byType(MuscleGroupBadge),
                          matching: find.byType(Container),
                        )
                        .first,
                  )
                  .decoration!
              as BoxDecoration;
      expect(decoration.border!.top.color, Colors.teal);
    },
  );
}
