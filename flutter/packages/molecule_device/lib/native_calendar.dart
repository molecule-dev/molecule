import 'package:device_calendar_plus/device_calendar_plus.dart';
import 'package:molecule_core/molecule_core.dart';
export 'package:device_calendar_plus/device_calendar_plus.dart';

bool eventsOverlap(Event a, Event b) =>
    a.startDate.isBefore(b.endDate) && b.startDate.isBefore(a.endDate);
int getEventDuration(Event event) =>
    (event.endDate.difference(event.startDate).inMilliseconds / 60000).round();

typedef QuickEvent = ({
  String title,
  String calendarId,
  DateTime start,
  DateTime end,
});
QuickEvent? parseQuickEvent(String text, String calendarId, {DateTime? now}) {
  final title = text
      .split(
        RegExp(
          r'(?:^|\s)(?:at|on|tomorrow|today)(?:\s|$)',
          caseSensitive: false,
        ),
      )
      .first
      .trim();
  if (title.isEmpty) return null;
  final base = now ?? DateTime.now();
  final start = base.copyWith(
    hour: base.hour + 1,
    minute: 0,
    second: 0,
    millisecond: 0,
    microsecond: 0,
  );
  return (
    title: title,
    calendarId: calendarId,
    start: start,
    end: start.add(const Duration(hours: 1)),
  );
}

abstract interface class DeviceCalendarProvider {
  Future<List<Calendar>> getCalendars();
  Future<List<Event>> getEvents(
    DateTime start,
    DateTime end, {
    List<String>? calendarIds,
    String? query,
    int? limit,
  });
  Future<Event?> getEventById(String id, String calendarId);
  Future<String> createEvent(
    QuickEvent event, {
    bool allDay,
    String? description,
    String? location,
    String? url,
    String? timezone,
    EventAvailability availability,
    RecurrenceRule? recurrence,
    List<Duration>? reminders,
    EventOptionsAndroid? android,
  });
  Future<void> updateEvent(
    String id, {
    String? title,
    DateTime? start,
    DateTime? end,
    Patch<String>? description,
    Patch<String>? location,
    Patch<String>? url,
    Patch<List<Duration>>? reminders,
    bool? allDay,
    String? timezone,
    EventAvailability? availability,
    EventUpdateOptionsAndroid? android,
  });
  Future<void> deleteEvent(String id, String calendarId);
  Future<void> openEvent(String id, {bool edit});
  Future<CalendarPermissionStatus> permission({bool request});
  Future<void> openSettings();
}

const deviceCalendarBond = Bond<DeviceCalendarProvider>('device-calendar');

class NativeCalendar implements DeviceCalendarProvider {
  NativeCalendar({DeviceCalendar? calendar})
    : _store = calendar ?? DeviceCalendar.instance;
  final DeviceCalendar _store;
  Future<List<Calendar>> getCalendars() => _store.listCalendars();
  Future<List<Event>> getEvents(
    DateTime start,
    DateTime end, {
    List<String>? calendarIds,
    String? query,
    int? limit,
  }) async {
    if (end.isBefore(start)) throw ArgumentError.value(end, 'end');
    if (limit != null && limit < 0) throw RangeError.value(limit);
    if (limit == 0 || calendarIds?.isEmpty == true) return [];
    final keyword = query?.trim().toLowerCase() ?? '';
    final events =
        (await _store.listEvents(start, end, calendarIds: calendarIds))
            .where(
              (e) =>
                  (calendarIds == null || calendarIds.contains(e.calendarId)) &&
                  [e.title, e.description, e.location].whereType<String>().any(
                    (v) => v.toLowerCase().contains(keyword),
                  ),
            )
            .toList()
          ..sort((a, b) => a.startDate.compareTo(b.startDate));
    return limit == null ? events : events.take(limit).toList();
  }

  Future<Event?> getEventById(String id, String calendarId) async {
    final item = await _store.getEvent(id);
    return item?.calendarId == calendarId ? item : null;
  }

  Future<String> createEvent(
    QuickEvent event, {
    bool allDay = false,
    String? description,
    String? location,
    String? url,
    String? timezone,
    EventAvailability availability = EventAvailability.busy,
    RecurrenceRule? recurrence,
    List<Duration>? reminders,
    EventOptionsAndroid? android,
  }) => _store.createEvent(
    calendarId: event.calendarId,
    title: event.title,
    startDate: event.start,
    endDate: event.end,
    isAllDay: allDay,
    description: description,
    location: location,
    url: url,
    timeZone: timezone,
    availability: availability,
    recurrenceRule: recurrence,
    reminders: reminders,
    android: android,
  );
  Future<void> updateEvent(
    String id, {
    String? title,
    DateTime? start,
    DateTime? end,
    Patch<String>? description,
    Patch<String>? location,
    Patch<String>? url,
    Patch<List<Duration>>? reminders,
    bool? allDay,
    String? timezone,
    EventAvailability? availability,
    EventUpdateOptionsAndroid? android,
  }) => _store.updateEvent(
    instanceId: id,
    title: title,
    startDate: start,
    endDate: end,
    description: description,
    location: location,
    url: url,
    reminders: reminders,
    isAllDay: allDay,
    timeZone: timezone,
    availability: availability,
    android: android,
  );
  Future<void> deleteEvent(String id, String calendarId) async {
    final event = await getEventById(id, calendarId);
    if (event == null) throw StateError('Event not found in calendar');
    await _store.deleteEvent(instanceId: event.instanceId);
  }

  Future<void> openEvent(String id, {bool edit = false}) =>
      _store.showEventModal(id, edit: edit);
  Future<CalendarPermissionStatus> permission({bool request = false}) =>
      request ? _store.requestPermissions() : _store.hasPermissions();
  Future<void> openSettings() => _store.openAppSettings();
}
