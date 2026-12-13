import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  ScheduleEvent event(String name, int start, int end, {int weekday = 1}) =>
      ScheduleEvent(
        id: name,
        title: Text(name),
        weekday: weekday,
        start: start,
        end: end,
      );
  test('class schedule partitions connected intervals, reuses lanes and preserves input order', () {
    final lanes = assignLanes([
      event('c', 30, 50),
      event('b', 20, 40),
      event('a', 10, 30),
      event('d', 50, 60),
    ]);
    expect(lanes.map((v) => (v.event.id, v.lane, v.lanes)), [
      ('c', 0, 2),
      ('b', 1, 2),
      ('a', 0, 2),
      ('d', 0, 1),
    ]);
    expect(formatHourLabel(-10), '00:00');
    expect(formatHourLabel(589.9), '09:49');
  });
  testWidgets(
    'class schedule clips to the hour range, handles overlap and exposes empty slot actions',
    (tester) async {
      final clicks = <ScheduleEvent>[], slots = <ScheduleSlot>[];
      await tester.pumpWidget(
        host(
          ClassSchedule(
            events: [
              event('Algebra', 450, 540),
              event('Biology', 510, 570),
              event('Outside', 700, 740),
              event('Weekend', 500, 540, weekday: 6),
            ],
            dayHours: (8, 10),
            showWeekendCols: false,
            onEventClick: clicks.add,
            onSlotClick: slots.add,
          ),
        ),
      );
      expect(find.text('Weekend'), findsNothing);
      expect(find.text('Outside'), findsNothing);
      expect(find.text('08:00'), findsOneWidget);
      expect(
        tester.getCenter(find.text('Algebra')).dx,
        lessThan(tester.getCenter(find.text('Biology')).dx),
      );
      await tester.tap(find.text('Algebra'));
      expect(clicks.single.id, 'Algebra');
      await tester.tap(find.bySemanticsLabel('Empty slot, Tue 09:00'));
      expect(slots.single, (weekday: 2, start: 540));
    },
  );
  testWidgets(
    'day timeline positions fractional times, labels short intervals and respects hidden ticks',
    (tester) async {
      expect(formatHour(0), '12 AM');
      expect(formatHour(11.9999), '12 PM');
      expect(formatHour(13.5), '1:30 PM');
      expect(formatHour(double.nan), isEmpty);
      var taps = 0;
      Widget timeline(bool axis) => DayTimeline(
        startHour: 8,
        endHour: 11,
        pxPerHour: 80,
        showAxisLabels: axis,
        events: [
          DayTimelineEvent(
            id: 'a',
            title: 'Breakfast',
            startHour: 8.5,
            endHour: 9,
            onTap: () => taps++,
          ),
          const DayTimelineEvent(
            id: 'b',
            title: 'Check in',
            startHour: 10,
            endHour: 10,
          ),
        ],
      );
      await tester.pumpWidget(host(timeline(true)));
      expect(find.text('8 AM'), findsOneWidget);
      expect(
        find.bySemanticsLabel(RegExp('Check in from 10 AM to 10:15 AM')),
        findsOneWidget,
      );
      final row = find.ancestor(
        of: find.text('Breakfast'),
        matching: find.byType(Positioned),
      );
      expect(tester.getSize(row).height, 40);
      expect(tester.getTopLeft(row).dy, 40);
      await tester.tap(find.text('Breakfast'));
      expect(taps, 1);
      await tester.pumpWidget(host(timeline(false)));
      expect(find.text('8 AM'), findsNothing);
    },
  );
}
