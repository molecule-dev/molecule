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
    'empty views own recovery content and render custom media and rich headings',
    (tester) async {
      var recovered = 0;
      final action = TextButton(
        onPressed: () => recovered++,
        child: const Text('Retry'),
      );
      await tester.pumpWidget(
        host(
          ui.EmptyContent.fromView((
            title: const Chip(label: Text('Nothing here')),
            description: const Text('Update your criteria'),
            action: action,
          ), icon: const FlutterLogo()),
        ),
      );
      expect(find.byType(FlutterLogo), findsOneWidget);
      expect(find.text('Nothing here'), findsOneWidget);
      expect(find.text('Update your criteria'), findsOneWidget);
      await tester.tap(find.text('Retry'));
      await tester.pumpWidget(
        host(
          ui.EmptyState.fromView((
            title: 'No results',
            description: null,
            action: action,
          )),
        ),
      );
      expect(find.text('No results'), findsOneWidget);
      await tester.tap(find.text('Retry'));
      expect(recovered, 2);
    },
  );
  testWidgets(
    'user chip link customization isolates row taps and avatar sizes respect the theme',
    (tester) async {
      const user = ui.AvatarPerson('First Name', alt: 'Profile');
      final events = <String>[];
      for (final size in ui.AvatarSize.values) {
        await tester.pumpWidget(
          host(ui.AvatarStack(people: const [user], size: size)),
        );
        final context = tester.element(find.byType(ui.AvatarStack));
        expect(
          tester.getSize(find.byType(ui.AvatarStack)).width,
          size.side(MoleculeTheme.of(context)),
        );
      }
      await tester.pumpWidget(
        host(ui.UserChip(person: user, onTap: () => events.add('row'))),
      );
      expect(find.bySemanticsLabel(RegExp('Profile')), findsWidgets);
      await tester.tap(find.text('First Name'));
      await tester.pumpWidget(
        host(
          ui.UserChip(
            person: user,
            href: '/first',
            onTap: () => events.add('parent'),
            onNavigate: events.add,
            nameLinkBuilder: (context, link, name, navigate) => OutlinedButton(
              key: ValueKey(link),
              onPressed: navigate,
              child: name,
            ),
          ),
        ),
      );
      expect(find.bySemanticsLabel(RegExp('Profile')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('/first')));
      expect(events, ['row', '/first']);
    },
  );
}
