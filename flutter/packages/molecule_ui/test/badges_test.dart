import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;
import 'package:molecule_core/molecule_core.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'status variants resolve tokens, optional icon, uppercase and pill dot',
    (tester) async {
      for (final tone in ui.StatusKind.values) {
        await tester.pumpWidget(
          host(
            Column(
              children: [
                ui.StatusBadge(
                  'New',
                  icon: const Icon(Icons.info),
                  kind: tone,
                  uppercase: true,
                ),
                ui.StatusPill('Open', kind: tone),
                const ui.StatusPill('Closed', dot: false),
              ],
            ),
          ),
        );
        expect(find.text('NEW'), findsOneWidget);
        expect(find.byIcon(Icons.info), findsOneWidget);
        expect(find.byType(ui.NotificationDot), findsOneWidget);
        final context = tester.element(find.byType(ui.StatusBadge));
        expect(
          tester.widget<Chip>(find.byType(Chip).first).side!.color,
          tone.resolve(context),
        );
      }
    },
  );
  testWidgets(
    'notification count preserves full accessible label and hides zero across placements',
    (tester) async {
      await tester.pumpWidget(host(const ui.NotificationBadge(count: 0)));
      expect(find.byType(Badge), findsNothing);
      await tester.pumpWidget(
        host(const ui.NotificationBadge(count: 0, hideOnZero: false)),
      );
      expect(find.text('0'), findsOneWidget);
      for (final alignment in [
        Alignment.topRight,
        Alignment.topLeft,
        Alignment.bottomLeft,
        Alignment.bottomRight,
      ]) {
        await tester.pumpWidget(
          host(
            ui.NotificationWrapper(
              count: 104,
              placement: alignment,
              child: const Icon(Icons.mail),
            ),
          ),
        );
        expect(find.text('99+'), findsOneWidget);
        expect(find.bySemanticsLabel('104'), findsOneWidget);
        final position = tester.widget<Positioned>(
          find
              .ancestor(
                of: find.byType(ui.NotificationBadge),
                matching: find.byType(Positioned),
              )
              .first,
        );
        expect(position.top != null, alignment.y < 0);
        expect(position.left != null, alignment.x < 0);
      }
      await tester.pumpWidget(
        host(
          const Stack(
            children: [
              ui.NotificationDot(corner: true, size: 12),
              ui.NotificationDot(visible: false),
            ],
          ),
        ),
      );
      expect(find.byType(PositionedDirectional), findsOneWidget);
    },
  );
  testWidgets(
    'avatar stack overflow, alternatives, names and linked user chip',
    (tester) async {
      const users = [
        ui.AvatarPerson('First Person', alt: 'First'),
        ui.AvatarPerson('Second'),
        ui.AvatarPerson('Third'),
      ];
      await tester.pumpWidget(
        host(const ui.AvatarStack(people: users, max: 1)),
      );
      expect(find.bySemanticsLabel('First'), findsOneWidget);
      expect(find.text('+2'), findsOneWidget);
      expect(find.bySemanticsLabel('+2 more'), findsOneWidget);
      String? selected;
      await tester.pumpWidget(
        host(
          ui.UserChip(
            person: users.first,
            href: '/first',
            onNavigate: (v) => selected = v,
            subtitle: const Text('Team'),
            trailing: const Icon(Icons.more_vert),
          ),
        ),
      );
      expect(find.bySemanticsLabel('First'), findsNothing);
      expect(find.text('Team'), findsOneWidget);
      await tester.tap(find.text('First Person'));
      expect(selected, '/first');
      await tester.pumpWidget(host(const ui.AvatarStack(people: [])));
      expect(find.byType(ui.Avatar), findsNothing);
    },
  );
}
