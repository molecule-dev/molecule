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
    'address formats partial localities, optional lines and dial targets',
    (tester) async {
      const a = Address(
        line1: 'One',
        line2: 'Two',
        city: 'Boston',
        state: 'MA',
        postalCode: '02111',
        country: 'US',
      );
      expect(const Address(state: 'MA', city: '', postalCode: '02111').lines, [
        'MA 02111',
      ]);
      expect(const Address().lines, isEmpty);
      Uri? dialed;
      await tester.pumpWidget(
        host(
          AddressDisplay(
            address: a,
            name: const Text('Ada'),
            phone: '+123',
            leading: const Icon(Icons.home),
            actions: const Text('Edit'),
            open: (v) => dialed = v,
          ),
        ),
      );
      expect(find.text('One\nTwo\nBoston, MA 02111\nUS'), findsOneWidget);
      expect(find.text('Ada'), findsOneWidget);
      expect(find.text('Edit'), findsOneWidget);
      expect(find.byIcon(Icons.home), findsOneWidget);
      await tester.tap(find.text('+123'));
      expect(dialed.toString(), 'tel:+123');
      await tester.pumpWidget(
        host(const AddressDisplay(address: a, inline: true)),
      );
      expect(find.text('One, Two, Boston, MA 02111, US'), findsOneWidget);
      expect(find.byType(TextButton), findsNothing);
    },
  );
  testWidgets(
    'contact card and row separate links, open gesture and nested actions',
    (tester) async {
      const info = ContactFields(
        name: 'Ada Doe',
        role: Text('Lead'),
        company: Text('Studio'),
        phone: '+123',
        email: 'ada@example.test',
        address: Text('Boston'),
      );
      for (final layout in ContactLayout.values) {
        final events = <String>[];
        await tester.pumpWidget(
          host(
            ContactDisplay(
              contact: info,
              layout: layout,
              actions: TextButton(
                onPressed: () => events.add('action'),
                child: const Text('Edit'),
              ),
              onTap: () => events.add('open'),
              open: (uri) => events.add(uri.toString()),
            ),
          ),
        );
        for (final value in ['Lead', 'Studio', 'Ada Doe', 'AD']) {
          expect(find.text(value), findsOneWidget);
        }
        await tester.tap(find.text('Ada Doe'));
        await tester.tap(find.text('Edit'));
        expect(events, ['open', 'action']);
        if (layout == ContactLayout.compact) {
          for (final value in ['+123', 'ada@example.test', 'Boston']) {
            expect(find.text(value), findsNothing);
          }
        } else {
          expect(find.text('Boston'), findsOneWidget);
          await tester.tap(find.text('+123'));
          await tester.tap(find.text('ada@example.test'));
          expect(events, [
            'open',
            'action',
            'tel:+123',
            'mailto:ada@example.test',
          ]);
        }
      }
    },
  );
  testWidgets(
    'definition fields adapt from two columns to one and retain header actions',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(1280, 720));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      var count = 0;
      Widget card(double width) => host(
        SizedBox(
          width: width,
          child: InfoCard(
            title: const Text('Account'),
            icon: const Icon(Icons.person),
            actions: TextButton(
              onPressed: () => count++,
              child: const Text('Edit'),
            ),
            columns: 2,
            fields: const [
              DefinitionField(
                Text('City'),
                Text('Paris'),
                icon: Icon(Icons.place),
              ),
              DefinitionField(Text('Country'), Text('France')),
            ],
          ),
        ),
      );
      await tester.pumpWidget(card(1200));
      final a = find.text('City'), b = find.text('Country');
      expect(tester.getTopLeft(a).dx, lessThan(tester.getTopLeft(b).dx));
      expect(find.byIcon(Icons.place), findsOneWidget);
      expect(find.byIcon(Icons.person), findsOneWidget);
      await tester.tap(find.text('Edit'));
      expect(count, 1);
      await tester.pumpWidget(card(290));
      expect(
        tester.getTopLeft(b).dy,
        greaterThan(tester.getBottomLeft(find.text('Paris')).dy),
      );
      expect(find.text('France'), findsOneWidget);
      await tester.pumpWidget(host(const DefinitionList(fields: [])));
      expect(find.text('City'), findsNothing);
    },
  );
}
