import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  final date = DateTime(2026, 1, 14);
  DateTime at(int hour) => date.copyWith(hour: hour);
  CalendarEvent event(String id, int start, int end) => CalendarEvent(
    id: id,
    title: 'Meeting $id',
    start: at(start),
    end: at(end),
  );
  test(
    'calendar provider navigates by view and snapshots immutable event data',
    () {
      final source = [event('a', 8, 9)];
      final c = FlutterCalendarProvider(
        clock: () => date,
        defaultFirstDay: 1,
      ).createCalendar(CalendarOptions(events: source));
      addTearDown(c.dispose);
      source.clear();
      expect(c.events.single.id, 'a');
      expect(c.firstDay, 1);
      c.next();
      expect(c.date, DateTime(2026, 2, 14));
      c.prev();
      expect(c.date, date);
      c
        ..setView(CalendarView.week)
        ..prev();
      expect(c.date, DateTime(2026, 1, 7));
      c
        ..setView(CalendarView.day)
        ..next();
      expect(c.date, DateTime(2026, 1, 8));
      c
        ..setView(CalendarView.agenda)
        ..prev();
      expect(c.date, DateTime(2026, 1, 7));
      c.today();
      expect(c.date, date);
      final metadata = {'owner': 'Ada'};
      c.updateEvent('a', title: 'Review', metadata: metadata, allDay: true);
      metadata.clear();
      expect(c.events.single.metadata, {'owner': 'Ada'});
      expect(c.events.single.title, 'Review');
      expect(c.events.single.allDay, isTrue);
      expect(() => c.events.clear(), throwsUnsupportedError);
      expect(c.drop('a', at(10), at(11)), isFalse);
      c
        ..addEvent(event('b', 10, 11))
        ..removeEvent('a');
      expect(c.events.single.id, 'b');
      c.setEvents([event('c', 12, 13), event('b', 10, 11)]);
      expect(c.during(at(11), at(14)).single.id, 'c');
      c.destroy();
      expect(c.events, isEmpty);
    },
  );
  test('calendar editable changes enforce overlap and minimum duration before callbacks', () {
    final drops = <EventChange>[], sizes = <EventChange>[];
    final c = const FlutterCalendarProvider(allowEventOverlap: false)
        .createCalendar(
          CalendarOptions(
            events: [event('a', 8, 9), event('b', 10, 11)],
            editable: true,
            onEventDrop: drops.add,
            onEventResize: sizes.add,
          ),
        );
    addTearDown(c.dispose);
    expect(c.drop('a', at(9), at(11)), isFalse);
    expect(drops, isEmpty);
    expect(c.drop('a', at(9), at(10)), isTrue);
    expect(drops.single.event.start, at(9));
    expect(c.resize('a', at(9), at(9)), isTrue);
    expect(sizes.single.newEnd, at(9).copyWith(minute: 30));
    expect(c.resize('a', at(9).copyWith(minute: 50), at(10)), isFalse);
    expect(c.events.first.end, sizes.single.newEnd);
    expect(c.resize('absent', at(9), at(10)), isFalse);
  });
  testWidgets(
    'mini calendar supports controlled month changes, disabled dates, six weeks and locale',
    (tester) async {
      final changes = <DateTime>[], selected = <DateTime>[];
      await tester.pumpWidget(
        host(
          MiniCalendar(
            month: date,
            selected: date,
            locale: 'fr',
            isDisabled: (d) => d.day == 15,
            onSelect: selected.add,
            onMonthChange: changes.add,
          ),
        ),
      );
      expect(find.text('janvier 2026'), findsOneWidget);
      expect(find.byType(TextButton), findsNWidgets(42));
      await tester.tap(find.text('15'));
      expect(selected, isEmpty);
      await tester.tap(find.text('16'));
      expect(selected.single, DateTime(2026, 1, 16));
      await tester.tap(find.byTooltip('Next month'));
      await tester.pumpAndSettle();
      expect(changes.single, DateTime(2026, 2));
      expect(find.text('janvier 2026'), findsOneWidget);
      await tester.pumpWidget(host(MiniCalendar(selected: date)));
      await tester.tap(find.byTooltip('Previous month'));
      await tester.pumpAndSettle();
      expect(find.text('December 2025'), findsOneWidget);
    },
  );
  testWidgets(
    'calendar renders selected events, editable controls and week and agenda views',
    (tester) async {
      final taps = <CalendarEvent>[], days = <DateTime>[];
      final c = const FlutterCalendarProvider().createCalendar(
        CalendarOptions(
          date: date,
          events: [event('a', 8, 9), event('b', 10, 11)],
          editable: true,
          onEventClick: taps.add,
          onDateClick: days.add,
        ),
      );
      addTearDown(c.dispose);
      await tester.pumpWidget(host(EventCalendar(calendar: c)));
      await tester.pumpAndSettle();
      await tester.tap(find.text('15'));
      await tester.pumpAndSettle();
      expect(days.single.day, 15);
      expect(find.text('No events'), findsOneWidget);
      await tester.tap(find.text('Week'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Meeting a'));
      expect(taps.single.id, 'a');
      await tester.tap(find.byTooltip('Edit event').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Extend by 30 minutes'));
      await tester.pumpAndSettle();
      expect(c.events.first.end, at(9).copyWith(minute: 30));
      await tester.tap(find.byTooltip('Edit event').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Move one day later'));
      await tester.pumpAndSettle();
      expect(c.events.first.start.day, 15);
      await tester.tap(find.text('Day'));
      await tester.pumpAndSettle();
      expect(find.text('Meeting b'), findsNothing);
      await tester.tap(find.text('Agenda'));
      await tester.pumpAndSettle();
      expect(find.text('Meeting a'), findsOneWidget);
      await tester.tap(find.byTooltip('Next'));
      await tester.pumpAndSettle();
      expect(c.date.day, 16);
      expect(find.text('No events'), findsOneWidget);
    },
  );
}
