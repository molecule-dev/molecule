import 'package:device_calendar_plus/device_calendar_plus.dart';
import 'package:flutter/foundation.dart'
    show TargetPlatform, defaultTargetPlatform, kIsWeb;
import 'package:molecule_core/molecule_core.dart';
export 'package:device_calendar_plus/device_calendar_plus.dart';

bool eventsOverlap(Event a, Event b) =>
    a.startDate.isBefore(b.endDate) && b.startDate.isBefore(a.endDate);
int getEventDuration(Event event) =>
    (event.endDate.difference(event.startDate).inMilliseconds / 60000).round();

const _shortWeekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const _shortMonths = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

bool _isSameCalendarDay(DateTime a, DateTime b) =>
    a.year == b.year && a.month == b.month && a.day == b.day;

String _formatMonthDay(DateTime d) => '${_shortMonths[d.month - 1]} ${d.day}';

String _formatTime12h(DateTime d) {
  final period = d.hour >= 12 ? 'PM' : 'AM';
  final hour12 = d.hour % 12 == 0 ? 12 : d.hour % 12;
  final minute = d.minute.toString().padLeft(2, '0');
  return '$hour12:$minute $period';
}

/// Format an event's time range for display (handles all-day, same-day, and multi-day).
String formatEventTimeRange(Event event, {String locale = 'en-US'}) {
  final start = event.startDate;
  final end = event.endDate;
  final sameDay = _isSameCalendarDay(start, end);
  if (event.isAllDay) {
    if (sameDay) {
      return '${_shortWeekdays[start.weekday - 1]}, ${_formatMonthDay(start)}';
    }
    return '${_formatMonthDay(start)} - ${_formatMonthDay(end)}';
  }
  if (sameDay) {
    return '${_formatTime12h(start)} - ${_formatTime12h(end)}';
  }
  return '${_formatMonthDay(start)}, ${_formatTime12h(start)} - '
      '${_formatMonthDay(end)}, ${_formatTime12h(end)}';
}

typedef CalendarCapabilities = ({
  bool supported,
  bool canRead,
  bool canWrite,
  bool supportsReminders,
  bool supportsRecurrence,
  bool supportsAttendees,
});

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
  Future<void> openCalendar({DateTime? date});
  Future<void> openEvent(String id, {bool edit});
  Future<CalendarPermissionStatus> permission({bool request});
  Future<void> openSettings();
  Future<CalendarCapabilities> getCapabilities();
}

const deviceCalendarBond = Bond<DeviceCalendarProvider>('device-calendar');

class NativeCalendar implements DeviceCalendarProvider {
  NativeCalendar({
    DeviceCalendar? calendar,
    Future<void> Function(DateTime? date)? openCalendarHandler,
  }) : _store = calendar ?? DeviceCalendar.instance,
       _openCalendarHandler = openCalendarHandler;
  final DeviceCalendar _store;
  final Future<void> Function(DateTime? date)? _openCalendarHandler;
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

  @override
  Future<void> openCalendar({DateTime? date}) {
    if (_openCalendarHandler != null) return _openCalendarHandler(date);
    return _store.showCreateEventModal(startDate: date);
  }

  @override
  Future<void> openEvent(String id, {bool edit = false}) =>
      _store.showEventModal(id, edit: edit);
  @override
  Future<CalendarPermissionStatus> permission({bool request = false}) =>
      request ? _store.requestPermissions() : _store.hasPermissions();
  @override
  Future<void> openSettings() => _store.openAppSettings();
  @override
  Future<CalendarCapabilities> getCapabilities() async {
    final supported =
        !kIsWeb &&
        const [
          TargetPlatform.android,
          TargetPlatform.iOS,
        ].contains(defaultTargetPlatform);
    if (!supported) {
      return (
        supported: false,
        canRead: false,
        canWrite: false,
        supportsReminders: false,
        supportsRecurrence: false,
        supportsAttendees: false,
      );
    }
    final status = await permission();
    final canRead = status == CalendarPermissionStatus.granted;
    final canWrite =
        status == CalendarPermissionStatus.granted ||
        status == CalendarPermissionStatus.writeOnly;
    return (
      supported: true,
      canRead: canRead,
      canWrite: canWrite,
      supportsReminders: true,
      supportsRecurrence: true,
      supportsAttendees: true,
    );
  }
}
