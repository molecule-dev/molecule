import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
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
  CalendarPermissionStatus permStatus = CalendarPermissionStatus.granted;
  List<Calendar> calendars = const [];
  @override
  Future<List<Calendar>> listCalendars() async => calendars;
  @override
  Future<CalendarPermissionStatus> hasPermissions() async => permStatus;
  @override
  Future<CalendarPermissionStatus> requestPermissions({
    CalendarAccessLevel level = CalendarAccessLevel.full,
  }) async => permStatus;
  @override
  Future<List<Event>> listEvents(
    DateTime startDate,
    DateTime endDate, {
    List<String>? calendarIds,
  }) async => [meeting(12), meeting(10, calendar: 'home'), meeting(11)];
  @override
  Future<Event?> getEvent(String id) async =>
      id == 'event' ? meeting(11) : null;
  @override
  dynamic noSuchMethod(Invocation i) {
    calls.add(i);
    if (i.memberName == #createEvent) return Future.value('created');
    if (i.memberName == #updateEvent ||
        i.memberName == #deleteEvent ||
        i.memberName == #showEventModal ||
        i.memberName == #showCreateEventModal ||
        i.memberName == #openAppSettings) {
      return Future<void>.value();
    }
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

  test('Calendar formatEventTimeRange, capabilities, openCalendar, permissions, validation, and bond isolation', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    addTearDown(() {
      debugDefaultTargetPlatformOverride = null;
      reset();
    });

    // formatEventTimeRange: all-day same-day, all-day multi-day, timed same-day, timed multi-day
    final allDaySingle = Event(
      eventId: 'a1',
      instanceId: 'a1',
      calendarId: 'work',
      title: 'Holiday',
      startDate: DateTime.utc(2026, 1, 5),
      endDate: DateTime.utc(2026, 1, 5),
      isAllDay: true,
      availability: EventAvailability.free,
      status: EventStatus.confirmed,
      isRecurring: false,
    );
    expect(formatEventTimeRange(allDaySingle), 'Mon, Jan 5');

    final allDayMulti = Event(
      eventId: 'a2',
      instanceId: 'a2',
      calendarId: 'work',
      title: 'Retreat',
      startDate: DateTime.utc(2026, 1, 5),
      endDate: DateTime.utc(2026, 1, 8),
      isAllDay: true,
      availability: EventAvailability.busy,
      status: EventStatus.confirmed,
      isRecurring: false,
    );
    expect(formatEventTimeRange(allDayMulti), 'Jan 5 - Jan 8');

    final timedSameDay = Event(
      eventId: 't1',
      instanceId: 't1',
      calendarId: 'work',
      title: 'Standup',
      startDate: DateTime.utc(2026, 1, 5, 9, 5),
      endDate: DateTime.utc(2026, 1, 5, 13, 30),
      isAllDay: false,
      availability: EventAvailability.busy,
      status: EventStatus.confirmed,
      isRecurring: false,
    );
    expect(formatEventTimeRange(timedSameDay), '9:05 AM - 1:30 PM');

    final timedMultiDay = Event(
      eventId: 't2',
      instanceId: 't2',
      calendarId: 'work',
      title: 'Hackathon',
      startDate: DateTime.utc(2026, 1, 5, 0, 0),
      endDate: DateTime.utc(2026, 1, 6, 12, 0),
      isAllDay: false,
      availability: EventAvailability.busy,
      status: EventStatus.confirmed,
      isRecurring: false,
    );
    expect(
      formatEventTimeRange(timedMultiDay),
      'Jan 5, 12:00 AM - Jan 6, 12:00 PM',
    );

    // Capabilities across granted, writeOnly, denied, and unsupported desktop platform
    store.permStatus = CalendarPermissionStatus.granted;
    var caps = await calendar.getCapabilities();
    expect(caps.supported, isTrue);
    expect(caps.canRead, isTrue);
    expect(caps.canWrite, isTrue);
    expect(caps.supportsReminders, isTrue);
    expect(caps.supportsRecurrence, isTrue);
    expect(caps.supportsAttendees, isTrue);

    store.permStatus = CalendarPermissionStatus.writeOnly;
    caps = await calendar.getCapabilities();
    expect(caps.canRead, isFalse);
    expect(caps.canWrite, isTrue);

    store.permStatus = CalendarPermissionStatus.denied;
    caps = await calendar.getCapabilities();
    expect(caps.canRead, isFalse);
    expect(caps.canWrite, isFalse);

    debugDefaultTargetPlatformOverride = TargetPlatform.linux;
    caps = await calendar.getCapabilities();
    expect(caps.supported, isFalse);
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;

    // openCalendar (default modal + injected handler), openEvent, openSettings, getCalendars, permission
    final targetDate = DateTime.utc(2026, 6, 15);
    await calendar.openCalendar(date: targetDate);
    expect(store.calls.last.memberName, #showCreateEventModal);
    expect(store.calls.last.namedArguments[#startDate], targetDate);

    DateTime? openedDate;
    final withHook = NativeCalendar(
      calendar: store,
      openCalendarHandler: (d) async => openedDate = d,
    );
    await withHook.openCalendar(date: targetDate);
    expect(openedDate, targetDate);

    await calendar.openEvent('event-11', edit: true);
    expect(store.calls.last.memberName, #showEventModal);
    await calendar.openSettings();
    expect(store.calls.last.memberName, #openAppSettings);
    expect(await calendar.getCalendars(), isEmpty);
    expect(
      await calendar.permission(request: true),
      CalendarPermissionStatus.denied,
    );

    // Validation edge cases on getEvents
    await expectLater(
      calendar.getEvents(start.add(const Duration(hours: 1)), start),
      throwsArgumentError,
    );
    await expectLater(
      calendar.getEvents(start, start.add(const Duration(hours: 1)), limit: -1),
      throwsRangeError,
    );
    expect(
      await calendar.getEvents(
        start,
        start.add(const Duration(hours: 1)),
        limit: 0,
      ),
      isEmpty,
    );
    expect(
      await calendar.getEvents(
        start,
        start.add(const Duration(hours: 1)),
        calendarIds: const [],
      ),
      isEmpty,
    );

    // Bond-key isolation ('device-calendar' does not collide with 'calendar')
    const uiCalendarBond = Bond<String>('calendar');
    bond(deviceCalendarBond, calendar);
    bond(uiCalendarBond, 'ui-widget-calendar');
    expect(getProvider(deviceCalendarBond), same(calendar));
    expect(getProvider(uiCalendarBond), 'ui-widget-calendar');
  });
}
