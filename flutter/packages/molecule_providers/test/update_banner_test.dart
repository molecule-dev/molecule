import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Update implements UpdateWorker {
  final controller = StreamController<bool>.broadcast();
  Stream<bool> get changes => controller.stream;
  bool waiting = false;
  int count = 0;
  void activate() {
    count++;
  }
}

void main() {
  testWidgets(
    'PWA banner announces a waiting version, shortens long summaries and blocks repeat activation',
    (tester) async {
      final worker = _Update();
      final checker = VersionChecker(
        initial: const VersionInfo(),
        reload: () {},
        worker: worker,
      );
      addTearDown(checker.dispose);
      addTearDown(worker.controller.close);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 260,
              child: UpdateBanner(
                provider: checker,
                summary: (text: 'Release details ' * 12, compact: '3 fixes'),
              ),
            ),
          ),
        ),
      );
      expect(find.byType(FilledButton), findsNothing);
      worker.waiting = true;
      worker.controller.add(true);
      await tester.pumpAndSettle();
      expect(find.text('3 fixes'), findsOneWidget);
      await tester.tap(find.byType(FilledButton));
      await tester.pumpAndSettle();
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      expect(worker.count, 1);
      worker.waiting = false;
      worker.controller.add(false);
      await tester.pumpAndSettle();
      expect(find.byType(FilledButton), findsNothing);
    },
  );

  testWidgets(
    'UpdateBanner loads summary asynchronously without blocking and resets busy state for subsequent updates',
    (tester) async {
      final worker = _Update();
      final checker = VersionChecker(
        initial: const VersionInfo(),
        reload: () {},
        worker: worker,
      );
      addTearDown(checker.dispose);
      addTearDown(worker.controller.close);
      final summaryCompleter = Completer<({String text, String compact})?>();
      var loaderCalls = 0;

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 240,
              child: UpdateBanner(
                provider: checker,
                summaryLoader: () {
                  loaderCalls++;
                  return summaryCompleter.future;
                },
              ),
            ),
          ),
        ),
      );

      worker.waiting = true;
      worker.controller.add(true);
      await tester.pump();
      // Banner renders immediately even while summary is still loading.
      expect(find.byType(FilledButton), findsOneWidget);
      expect(loaderCalls, 1);

      summaryCompleter.complete((
        text: 'Three major new capabilities and two bug fixes for every view',
        compact: '3 features, 2 fixes',
      ));
      await tester.pumpAndSettle();
      expect(find.text('3 features, 2 fixes'), findsOneWidget);
      expect(find.byType(Tooltip), findsOneWidget);

      await tester.tap(find.byType(FilledButton));
      await tester.pump();
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );

      // Clearing and receiving a later update re-enables the Update button.
      worker.waiting = false;
      worker.controller.add(false);
      await tester.pumpAndSettle();
      worker.waiting = true;
      worker.controller.add(true);
      await tester.pumpAndSettle();
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNotNull,
      );
    },
  );
}
