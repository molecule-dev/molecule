import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  testWidgets(
    'tour waits before showing, navigates both ways and completes exactly once',
    (tester) async {
      final a = GlobalKey(), b = GlobalKey(), ready = Completer<void>();
      final events = <String>[];
      bond(ui.tourBond, const ui.FlutterTour());
      addTearDown(() => unbond(ui.tourBond));
      final tour = getProvider(ui.tourBond).createTour(
        ui.TourOptions(
          [
            ui.TourStep(
              target: a,
              title: 'First',
              content: 'Read this',
              beforeShow: () => ready.future,
              action: () => events.add('shown'),
            ),
            ui.TourStep(
              target: b,
              title: 'Second',
              content: 'Finish here',
              placement: ui.TourPlacement.top,
            ),
          ],
          onComplete: () => events.add('done'),
          onCancel: () => events.add('cancel'),
        ),
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: Column(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text('A', key: a),
                Text('B', key: b),
              ],
            ),
          ),
        ),
      );
      final starting = tour.start();
      await tester.pump();
      expect(find.text('First'), findsNothing);
      ready.complete();
      await starting;
      await tester.pumpAndSettle();
      expect(tour.isActive, isTrue);
      expect(tour.hasOverlay, isTrue);
      expect(tour.hasButtons, isTrue);
      expect(events, ['shown']);
      expect(
        tester.getTopLeft(find.text('First')).dy,
        greaterThan(tester.getBottomLeft(find.text('A')).dy),
      );
      expect(
        tester
            .widget<LinearProgressIndicator>(
              find.byType(LinearProgressIndicator),
            )
            .value,
        .5,
      );
      await tester.tap(find.text('Next'));
      await tester.pumpAndSettle();
      expect(tour.currentStep, 1);
      expect(
        tester.getBottomLeft(find.text('Second')).dy,
        lessThan(tester.getTopLeft(find.text('B')).dy),
      );
      await tour.next();
      expect(tour.isActive, isTrue);
      await tester.tap(find.text('Back'));
      await tester.pumpAndSettle();
      expect(tour.currentStep, 0);
      await tour.next();
      await tester.pumpAndSettle();
      await tester.tap(find.text('Done'));
      await tester.pumpAndSettle();
      tour.cancel();
      expect(tour.isActive, isFalse);
      expect(find.text('Second'), findsNothing);
      expect(events, ['shown', 'shown', 'done']);
    },
  );
  testWidgets(
    'tour cancel prevents a delayed step from opening and per-tour flags override defaults',
    (tester) async {
      final key = GlobalKey(), ready = Completer<void>();
      int cancelled = 0;
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: Center(child: Text('Target', key: key)),
          ),
        ),
      );
      final tour = const ui.FlutterTour().createTour(
        ui.TourOptions(
          [
            ui.TourStep(
              target: key,
              title: 'Guide',
              content: 'Start',
              beforeShow: () => ready.future,
            ),
          ],
          overlay: false,
          showButtons: false,
          showProgress: false,
          onCancel: () => cancelled++,
        ),
      );
      final pending = tour.start();
      tour.cancel();
      ready.complete();
      await pending;
      await tester.pumpAndSettle();
      expect(find.text('Guide'), findsNothing);
      expect(cancelled, 1);
      await tour.start();
      await tester.pumpAndSettle();
      expect(find.text('Guide'), findsOneWidget);
      expect(find.text('Done'), findsNothing);
      expect(find.byType(LinearProgressIndicator), findsNothing);
      expect(tour.hasOverlay, isFalse);
      await tester.tap(find.byType(CloseButton));
      await tester.pumpAndSettle();
      expect(cancelled, 2);
      expect(find.text('Guide'), findsNothing);
    },
  );
}
