import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/native_calendar.dart';

Event meeting(int hour, {String calendar = 'work'}) => Event(
  eventId: 'event',
  instanceId: 'event-$hour',
  calendarId: calendar,
  title: 'Planning',
  location: 'Room $hour',
  startDate: DateTime.utc(2026, 1, 1, hour),
  endDate: DateTime.utc(2026, 1, 1, hour + 1),
  isAllDay: false,
  availability: EventAvailability.busy,
  status: EventStatus.confirmed,
  isRecurring: true,
);

class _Calendar extends Fake implements DeviceCalendar {
  final calls = <Invocation>[];
  Future<List<Event>> listEvents(
    DateTime startDate,
    DateTime endDate, {
    List<String>? calendarIds,
  }) async => [meeting(12), meeting(10, calendar: 'home'), meeting(11)];
  Future<Event?> getEvent(String id) async =>
      id == 'event' ? meeting(11) : null;
  dynamic noSuchMethod(Invocation i) {
    calls.add(i);
    if (i.memberName == #createEvent) return Future.value('created');
    if (i.memberName == #updateEvent || i.memberName == #deleteEvent)
      return Future<void>.value();
    return super.noSuchMethod(i);
  }
}

void main() {
  final start = DateTime.utc(2026);
  late _Calendar store;
  late NativeCalendar calendar;
  setUp(() {
    store = _Calendar();
    calendar = NativeCalendar(calendar: store);
  });
  test('Calendar search scopes and sorts occurrences before limiting, excludes touching boundaries', () async {
    final hits = await calendar.getEvents(
      start,
      start.add(const Duration(days: 1)),
      calendarIds: ['work'],
      query: 'ROOM',
      limit: 1,
    );
    expect(hits.single.instanceId, 'event-11');
    expect(eventsOverlap(hits.single, meeting(12)), isFalse);
    expect(eventsOverlap(hits.single, meeting(11)), isTrue);
    expect(getEventDuration(hits.single), 60);
  });
  test('Calendar quick entry rolls over midnight and patches distinguish omission from removal', () async {
    final draft = parseQuickEvent(
      'Review at noon',
      'work',
      now: DateTime.utc(2026, 1, 1, 23, 10),
    )!;
    expect(draft.start, DateTime.utc(2026, 1, 2));
    expect(draft.title, 'Review');
    expect(parseQuickEvent('tomorrow', 'work'), isNull);
    expect(
      await calendar.createEvent(
        draft,
        reminders: [const Duration(minutes: 10)],
      ),
      'created',
    );
    expect(store.calls.single.namedArguments[#reminders], [
      const Duration(minutes: 10),
    ]);
    expect(
      store.calls.single.namedArguments[#endDate],
      DateTime.utc(2026, 1, 2, 1),
    );
    await calendar.updateEvent(
      'event-11',
      location: const Patch.clear(),
      description: const Patch.set('Plan'),
    );
    final fields = store.calls.last.namedArguments;
    expect(fields[#instanceId], 'event-11');
    expect(fields[#url], isNull);
    expect(fields[#location], isA<PatchClear<String>>());
    expect(fields[#description], const Patch<String>.set('Plan'));
  });
  test('Calendar deletion rejects foreign calendars and targets the requested occurrence', () async {
    await expectLater(calendar.deleteEvent('event', 'home'), throwsStateError);
    expect(store.calls, isEmpty);
    await calendar.deleteEvent('event', 'work');
    expect(store.calls.single.namedArguments[#instanceId], 'event-11');
  });
}
