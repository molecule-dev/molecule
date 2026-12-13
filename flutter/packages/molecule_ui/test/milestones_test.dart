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
    'status timeline reaches the current step and leaves missing keys unreached',
    (tester) async {
      Widget build(String key) => host(
        ui.StatusTimeline(
          steps: const [
            ui.StatusTimelineStep('a', 'Start'),
            ui.StatusTimelineStep('b', 'Doing'),
            ui.StatusTimelineStep('c', 'End'),
          ],
          currentKey: key,
          ariaLabel: 'Progress',
        ),
      );
      await tester.pumpWidget(build('b'));
      expect(find.byIcon(Icons.circle), findsNWidgets(2));
      expect(find.byIcon(Icons.circle_outlined), findsOneWidget);
      expect(find.bySemanticsLabel('Progress'), findsOneWidget);
      expect(
        tester.getCenter(find.text('Start')).dy,
        lessThan(tester.getCenter(find.text('End')).dy),
      );
      await tester.pumpWidget(build('x'));
      expect(find.byIcon(Icons.circle), findsNothing);
    },
  );
  testWidgets(
    'stage timeline clamps fill, selects stages and supports no current or all done',
    (tester) async {
      int clicks = 0;
      Widget build(int current) => host(
        ui.StageTimeline(
          currentIndex: current,
          stages: [
            const ui.StageTimelineStage(id: '1', label: Text('First')),
            ui.StageTimelineStage(
              id: '2',
              label: const Text('Middle'),
              subtitle: const Text('Details'),
              onClick: () => clicks++,
            ),
            const ui.StageTimelineStage(id: '3', label: Text('Last')),
          ],
        ),
      );
      for (final i in [-1, 1, 3]) {
        await tester.pumpWidget(build(i));
        expect(
          tester
              .widget<LinearProgressIndicator>(
                find.byType(LinearProgressIndicator),
              )
              .value,
          i < 0
              ? 0
              : i > 2
              ? 1
              : .5,
        );
        expect(find.byIcon(Icons.check_circle), findsNWidgets(i.clamp(0, 3)));
        expect(
          find.byIcon(Icons.radio_button_checked),
          i == 1 ? findsOneWidget : findsNothing,
        );
        await tester.tap(find.text('Details'));
        await tester.tap(find.text('First'));
      }
      expect(clicks, 3);
    },
  );
  testWidgets(
    'order timeline supports independent completion, current marker, orientation and ETA',
    (tester) async {
      for (final axis in Axis.values) {
        await tester.pumpWidget(
          host(
            ui.OrderTimeline(
              orientation: axis,
              eta: const Text('Friday'),
              milestones: const [
                ui.OrderMilestone(
                  id: '1',
                  label: Text('Paid'),
                  completed: true,
                ),
                ui.OrderMilestone(
                  id: '2',
                  label: Text('Sent'),
                  detail: Text('Tracked'),
                  current: true,
                ),
                ui.OrderMilestone(id: '3', label: Text('Arrived')),
              ],
            ),
          ),
        );
        expect(find.text('Friday'), findsOneWidget);
        expect(find.text('Tracked'), findsOneWidget);
        for (final icon in [
          Icons.check_circle,
          Icons.radio_button_checked,
          Icons.radio_button_off,
        ]) {
          expect(find.byIcon(icon), findsOneWidget);
        }
        final delta =
            tester.getCenter(find.text('Arrived')) -
            tester.getCenter(find.text('Paid'));
        expect(axis == Axis.horizontal ? delta.dx : delta.dy, greaterThan(0));
      }
    },
  );
}
