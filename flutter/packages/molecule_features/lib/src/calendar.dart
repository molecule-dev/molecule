import 'dart:async';

import 'package:intl/date_symbol_data_local.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

const calendarBond = Bond<CalendarProvider>('calendar');

enum CalendarView { month, week, day, agenda }

class CalendarEvent {
  CalendarEvent({
    required this.id,
    required this.title,
    required this.start,
    required this.end,
    this.allDay = false,
    this.color,
    Map<String, Object?> metadata = const {},
  }) : metadata = Map.unmodifiable(metadata);
  final String id, title;
  final DateTime start, end;
  final bool allDay;
  final Color? color;
  final Map<String, Object?> metadata;
  bool overlaps(DateTime from, DateTime to) =>
      start.isBefore(to) && end.isAfter(from);
}

typedef EventChange = ({
  CalendarEvent event,
  DateTime newStart,
  DateTime newEnd,
});

class CalendarOptions {
  const CalendarOptions({
    required this.events,
    this.view,
    this.date,
    this.onEventClick,
    this.onDateClick,
    this.onEventDrop,
    this.onEventResize,
    this.editable = false,
    this.firstDay,
    this.locale,
  }) : assert(firstDay == null || firstDay >= 0 && firstDay < 7);
  final List<CalendarEvent> events;
  final CalendarView? view;
  final DateTime? date;
  final ValueChanged<CalendarEvent>? onEventClick;
  final ValueChanged<DateTime>? onDateClick;
  final ValueChanged<EventChange>? onEventDrop, onEventResize;
  final bool editable;
  final int? firstDay;
  final String? locale;
}

abstract interface class CalendarProvider {
  CalendarInstance createCalendar(CalendarOptions options);
}

class FlutterCalendarProvider implements CalendarProvider {
  const FlutterCalendarProvider({
    this.defaultView = CalendarView.month,
    this.defaultFirstDay = 0,
    this.allowEventOverlap = true,
    this.minEventDuration = const Duration(minutes: 30),
    this.clock = DateTime.now,
  }) : assert(defaultFirstDay >= 0 && defaultFirstDay < 7);
  final CalendarView defaultView;
  final int defaultFirstDay;
  final bool allowEventOverlap;
  final Duration minEventDuration;
  final DateTime Function() clock;
  @override
  CalendarInstance createCalendar(CalendarOptions options) =>
      CalendarInstance(options, this);
}

class CalendarInstance extends ChangeNotifier {
  CalendarInstance(this.options, this.config)
    : _events = [...options.events],
      _date = options.date ?? config.clock(),
      _view = options.view ?? config.defaultView;
  final CalendarOptions options;
  final FlutterCalendarProvider config;
  final List<CalendarEvent> _events;
  DateTime _date;
  CalendarView _view;
  int get firstDay => options.firstDay ?? config.defaultFirstDay;
  DateTime get date => _date;
  CalendarView get view => _view;
  List<CalendarEvent> get events => List.unmodifiable(_events);
  void setDate(DateTime next) {
    _date = next;
    notifyListeners();
  }

  void setView(CalendarView next) {
    _view = next;
    notifyListeners();
  }

  void today() => setDate(config.clock());
  void prev() => _navigate(-1);
  void next() => _navigate(1);
  void _navigate(int step) => setDate(switch (view) {
    CalendarView.month => date.copyWith(month: date.month + step),
    CalendarView.week => date.copyWith(day: date.day + 7 * step),
    _ => date.copyWith(day: date.day + step),
  });
  void setEvents(List<CalendarEvent> next) {
    _events
      ..clear()
      ..addAll(next);
    notifyListeners();
  }

  void addEvent(CalendarEvent event) {
    _events.add(event);
    notifyListeners();
  }

  void updateEvent(
    String id, {
    String? title,
    DateTime? start,
    DateTime? end,
    bool? allDay,
    Color? color,
    Map<String, Object?>? metadata,
  }) {
    final index = _events.indexWhere((e) => e.id == id);
    if (index < 0) return;
    final old = _events[index];
    _events[index] = CalendarEvent(
      id: id,
      title: title ?? old.title,
      start: start ?? old.start,
      end: end ?? old.end,
      allDay: allDay ?? old.allDay,
      color: color ?? old.color,
      metadata: metadata ?? old.metadata,
    );
    notifyListeners();
  }

  void removeEvent(String id) {
    _events.removeWhere((e) => e.id == id);
    notifyListeners();
  }

  void destroy() {
    _events.clear();
    notifyListeners();
  }

  void selectEvent(String id) {
    final event = _events.where((e) => e.id == id).firstOrNull;
    if (event != null) options.onEventClick?.call(event);
  }

  void selectDate(DateTime next) {
    setDate(next);
    options.onDateClick?.call(next);
  }

  bool drop(String id, DateTime start, DateTime end) =>
      _change(id, start, end, options.onEventDrop);
  bool resize(String id, DateTime start, DateTime end) {
    final minimum = start.add(
      config.minEventDuration.isNegative
          ? Duration.zero
          : config.minEventDuration,
    );
    return _change(
      id,
      start,
      end.isBefore(minimum) ? minimum : end,
      options.onEventResize,
    );
  }

  bool _change(
    String id,
    DateTime start,
    DateTime end,
    ValueChanged<EventChange>? callback,
  ) {
    if (!options.editable ||
        end.isBefore(start) ||
        !_events.any((e) => e.id == id))
      return false;
    if (!config.allowEventOverlap &&
        _events.any((e) => e.id != id && e.overlaps(start, end)))
      return false;
    updateEvent(id, start: start, end: end);
    final event = _events.where((e) => e.id == id).firstOrNull;
    if (event != null)
      callback?.call((event: event, newStart: start, newEnd: end));
    return true;
  }

  List<CalendarEvent> during(DateTime from, DateTime until) =>
      _events.where((e) => e.overlaps(from, until)).toList()
        ..sort((a, b) => a.start.compareTo(b.start));
}

class MiniCalendar extends StatefulWidget {
  const MiniCalendar({
    super.key,
    this.selected,
    this.onSelect,
    this.month,
    this.onMonthChange,
    this.locale,
    this.isDisabled,
    this.firstDay = 0,
    this.controller,
  }) : assert(firstDay >= 0 && firstDay <= 6);
  final DateTime? selected, month;
  final ValueChanged<DateTime>? onSelect, onMonthChange;
  final String? locale;
  final bool Function(DateTime)? isDisabled;
  final int firstDay;
  final CalendarInstance? controller;
  @override
  State<MiniCalendar> createState() => _MiniCalendarState();
}

class _MiniCalendarState extends State<MiniCalendar> {
  late DateTime _month = widget.selected ?? DateTime.now();
  @override
  void initState() {
    super.initState();
    unawaited(initializeDateFormatting());
  }

  @override
  Widget build(BuildContext context) {
    final month = widget.month ?? _month;
    final first = month.copyWith(
      day: 1,
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0,
      microsecond: 0,
    );
    final start = first.copyWith(
      day: 1 - (first.weekday - widget.firstDay) % 7,
    );
    final locale = dateLocale(widget.locale ?? translations.locale);
    final styles = Theme.of(context).textTheme,
        colors = Theme.of(context).colorScheme;
    void move(int delta) {
      final next = first.copyWith(month: first.month + delta);
      if (widget.month == null) setState(() => _month = next);
      widget.onMonthChange?.call(next);
    }

    Widget cell(DateTime day) {
      final selected = DateUtils.isSameDay(day, widget.selected);
      final disabled = widget.isDisabled?.call(day) ?? false;
      final calendar = widget.controller;
      final populated =
          calendar?.during(day, day.copyWith(day: day.day + 1)).isNotEmpty ??
          false;
      final label = DateFormat.yMMMMEEEEd(locale).format(day);
      void choose() => widget.onSelect?.call(day);
      final content = Semantics(
        selected: selected,
        button: true,
        label: label,
        enabled: !disabled,
        excludeSemantics: true,
        onTap: disabled ? null : choose,
        child: TextButton(
          style: TextButton.styleFrom(
            padding: EdgeInsets.zero,
            backgroundColor: selected ? colors.primaryContainer : null,
            foregroundColor: selected
                ? colors.onPrimaryContainer
                : day.month == first.month
                ? colors.onSurface
                : colors.onSurfaceVariant,
          ),
          onPressed: disabled ? null : choose,
          child: Text(
            '${day.day}',
            style: styles.labelMedium?.copyWith(
              decoration: populated ? TextDecoration.underline : null,
            ),
          ),
        ),
      );
      if (calendar == null || !calendar.options.editable || disabled)
        return content;
      return DragTarget<CalendarEvent>(
        onAcceptWithDetails: (info) {
          final e = info.data;
          final next = e.start.copyWith(
            year: day.year,
            month: day.month,
            day: day.day,
          );
          calendar.drop(e.id, next, next.add(e.end.difference(e.start)));
        },
        builder: (_, candidates, _) => ColoredBox(
          color: candidates.isEmpty
              ? colors.surface
              : colors.secondaryContainer,
          child: content,
        ),
      );
    }

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Row(
          children: [
            IconButton(
              tooltip: t(
                'miniCalendar.aria.previousMonth',
                defaultValue: 'Previous month',
              ),
              onPressed: () => move(-1),
              icon: const Icon(Icons.chevron_left),
            ),
            Expanded(
              child: Text(
                DateFormat.yMMMM(locale).format(first),
                textAlign: TextAlign.center,
                style: styles.titleMedium,
              ),
            ),
            IconButton(
              tooltip: t(
                'miniCalendar.aria.nextMonth',
                defaultValue: 'Next month',
              ),
              onPressed: () => move(1),
              icon: const Icon(Icons.chevron_right),
            ),
          ],
        ),
        Row(
          children: [
            for (int i = 0; i < 7; i++)
              Expanded(
                child: Text(
                  DateFormat(
                    'EEEEE',
                    locale,
                  ).format(start.copyWith(day: start.day + i)),
                  textAlign: TextAlign.center,
                ),
              ),
          ],
        ),
        for (int row = 0; row < 6; row++)
          Row(
            children: [
              for (int col = 0; col < 7; col++)
                Expanded(
                  child: cell(start.copyWith(day: start.day + row * 7 + col)),
                ),
            ],
          ),
      ],
    );
  }
}

class EventCalendar extends StatelessWidget {
  const EventCalendar({super.key, required this.calendar});
  final CalendarInstance calendar;
  @override
  Widget build(BuildContext context) {
    unawaited(initializeDateFormatting());
    return ListenableBuilder(
      listenable: calendar,
      builder: (context, _) {
        final theme = MoleculeTheme.of(context), options = calendar.options;
        final day = calendar.date.copyWith(
          hour: 0,
          minute: 0,
          second: 0,
          millisecond: 0,
          microsecond: 0,
        );
        final locale = dateLocale(options.locale ?? translations.locale);
        final start = calendar.view == CalendarView.week
            ? day.copyWith(day: day.day - (day.weekday - calendar.firstDay) % 7)
            : day;
        final days = switch (calendar.view) {
          CalendarView.week => 7,
          CalendarView.agenda => 30,
          _ => 1,
        };
        final events = calendar.during(
          start,
          start.copyWith(day: start.day + days),
        );
        Widget eventCard(CalendarEvent e) {
          final time = e.allDay
              ? t('calendar.allDay', defaultValue: 'All day')
              : '${DateFormat.jm(locale).format(e.start)} – ${DateFormat.jm(locale).format(e.end)}';
          final title = Text(e.title);
          final tile = ListTile(
            key: ValueKey(e.id),
            leading: Icon(Icons.event, color: e.color),
            title: title,
            subtitle: Text(
              '${DateFormat.MMMEd(locale).format(e.start)} · $time',
            ),
            onTap: () => calendar.selectEvent(e.id),
            trailing: options.editable
                ? PopupMenuButton<int>(
                    tooltip: t('calendar.edit', defaultValue: 'Edit event'),
                    onSelected: (value) {
                      if (value.abs() == 1) {
                        final next = e.start.copyWith(day: e.start.day + value);
                        calendar.drop(
                          e.id,
                          next,
                          next.add(e.end.difference(e.start)),
                        );
                      } else {
                        calendar.resize(
                          e.id,
                          e.start,
                          e.end.add(Duration(minutes: value)),
                        );
                      }
                    },
                    itemBuilder: (_) => [
                      PopupMenuItem(
                        value: -1,
                        child: Text(
                          t(
                            'calendar.previousDay',
                            defaultValue: 'Move one day earlier',
                          ),
                        ),
                      ),
                      PopupMenuItem(
                        value: 1,
                        child: Text(
                          t(
                            'calendar.nextDay',
                            defaultValue: 'Move one day later',
                          ),
                        ),
                      ),
                      PopupMenuItem(
                        value: -30,
                        child: Text(
                          t(
                            'calendar.shorten',
                            defaultValue: 'Shorten by 30 minutes',
                          ),
                        ),
                      ),
                      PopupMenuItem(
                        value: 30,
                        child: Text(
                          t(
                            'calendar.extend',
                            defaultValue: 'Extend by 30 minutes',
                          ),
                        ),
                      ),
                    ],
                  )
                : null,
          );
          return options.editable
              ? LongPressDraggable<CalendarEvent>(
                  data: e,
                  feedback: Material(
                    child: Card(
                      child: Padding(
                        padding: EdgeInsets.all(theme.gap),
                        child: title,
                      ),
                    ),
                  ),
                  child: tile,
                )
              : tile;
        }

        return ListView(
          padding: EdgeInsets.all(theme.smallGap),
          children: [
            Wrap(
              spacing: theme.smallGap,
              alignment: WrapAlignment.center,
              children: [
                for (final v in CalendarView.values)
                  ChoiceChip(
                    selected: calendar.view == v,
                    onSelected: (_) => calendar.setView(v),
                    label: Text(
                      t(
                        'calendar.view.${v.name}',
                        defaultValue:
                            v.name[0].toUpperCase() + v.name.substring(1),
                      ),
                    ),
                  ),
                TextButton(
                  onPressed: calendar.today,
                  child: Text(t('calendar.today', defaultValue: 'Today')),
                ),
              ],
            ),
            if (calendar.view == CalendarView.month)
              MiniCalendar(
                controller: calendar,
                firstDay: calendar.firstDay,
                month: day,
                selected: day,
                locale: locale,
                onMonthChange: calendar.setDate,
                onSelect: calendar.selectDate,
              )
            else
              Row(
                children: [
                  IconButton(
                    onPressed: calendar.prev,
                    tooltip: t('calendar.previous', defaultValue: 'Previous'),
                    icon: const Icon(Icons.chevron_left),
                  ),
                  Expanded(
                    child: TextButton(
                      onPressed: () => calendar.selectDate(day),
                      child: Text(DateFormat.yMMMMEEEEd(locale).format(day)),
                    ),
                  ),
                  IconButton(
                    onPressed: calendar.next,
                    tooltip: t('calendar.next', defaultValue: 'Next'),
                    icon: const Icon(Icons.chevron_right),
                  ),
                ],
              ),
            if (calendar.view == CalendarView.week)
              Wrap(
                alignment: WrapAlignment.center,
                children: [
                  for (int i = 0; i < 7; i++)
                    TextButton(
                      onPressed: () => calendar.selectDate(
                        start.copyWith(day: start.day + i),
                      ),
                      child: Text(
                        DateFormat.MMMEd(locale)
                            .format(start.copyWith(day: start.day + i)),
                      ),
                    ),
                ],
              ),
            if (events.isEmpty)
              Center(
                child: Text(t('calendar.empty', defaultValue: 'No events')),
              ),
            for (final entry in events) eventCard(entry),
          ],
        );
      },
    );
  }
}
