import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  testWidgets(
    'root boundary logs descendant render errors, localizes the alert and restores the previous handler',
    (tester) async {
      final original = ErrorWidget.builder;
      final events = <Properties>[];
      bond(loggerBond, Telemetry(sink: events.add));
      addTearDown(() => unbond(loggerBond));
      final broken = ValueNotifier(false);
      await tester.pumpWidget(
        MaterialApp(
          home: RootErrorBoundary(
            child: Column(
              children: [
                const Text('Sibling'),
                ValueListenableBuilder(
                  valueListenable: broken,
                  builder: (context, value, _) {
                    if (value) throw StateError('sensitive detail');
                    return const Text('Ready');
                  },
                ),
              ],
            ),
          ),
        ),
      );
      expect(find.text('Ready'), findsOneWidget);
      broken.value = true;
      await tester.pump();
      expect(tester.takeException(), isA<StateError>());
      await tester.pumpAndSettle();
      expect(find.text('Sibling'), findsNothing);
      expect(find.text('An unexpected error occurred.'), findsOneWidget);
      expect(events.single['message'], 'StateError');
      expect(events.single['logger'], 'render');
      expect(events.toString(), isNot(contains('sensitive detail')));
      translations.addTranslations('en', {'error.unknown': 'Recovery'});
      await tester.pump();
      expect(find.text('Recovery'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      expect(ErrorWidget.builder, same(original));
      broken.dispose();
    },
  );
  testWidgets(
    'root boundary delegates errors outside guarded subtrees to the existing builder',
    (tester) async {
      final prior = ErrorWidget.builder;
      ErrorWidget.builder = (_) => const Text('Other handler');
      addTearDown(() => ErrorWidget.builder = prior);
      await tester.pumpWidget(
        MaterialApp(
          home: Column(
            children: [
              const RootErrorBoundary(child: Text('Safe')),
              Builder(builder: (_) => throw FormatException('outside')),
            ],
          ),
        ),
      );
      expect(tester.takeException(), isA<FormatException>());
      await tester.pump();
      expect(find.text('Safe'), findsOneWidget);
      expect(find.text('Other handler'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    },
  );
}
