import 'dart:async';
import 'dart:math' show max, min;

import 'package:intl/date_symbol_data_local.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

String formatHourLabel(num minutes) {
  if (!minutes.isFinite || minutes < 0) return '00:00';
  final total = minutes.floor();
  return '${(total ~/ 60).toString().padLeft(2, '0')}:${(total % 60).toString().padLeft(2, '0')}';
}

String formatHour(num hour) {
  if (!hour.isFinite) return '';
  final total = (max(0, hour) * 60).round(), h = total ~/ 60, m = total % 60;
  final suffix = h >= 12 ? 'PM' : 'AM', display = (h + 11) % 12 + 1;
  return m == 0
      ? '$display $suffix'
      : '$display:${m.toString().padLeft(2, '0')} $suffix';
}

class ScheduleEvent {
  const ScheduleEvent({
    required this.id,
    required this.weekday,
    required this.start,
    required this.end,
    required this.title,
    this.subtitle,
    this.meta,
    this.accentColor,
  }) : assert(weekday >= 0 && weekday < 7);
  final String id;
  final int weekday, start, end;
  final Widget title;
  final Widget? subtitle, meta;
  final Color? accentColor;
}

typedef ScheduleSlot = ({int weekday, int start});
typedef AssignedLane = ({ScheduleEvent event, int lane, int lanes});
List<AssignedLane> assignLanes(List<ScheduleEvent> events) {
  final order = events.indexed.toList()
    ..sort((a, b) {
      final start = a.$2.start.compareTo(b.$2.start),
          end = a.$2.end.compareTo(b.$2.end);
      return start != 0
          ? start
          : end != 0
          ? end
          : a.$1.compareTo(b.$1);
    });
  final group = <int, int>{}, result = <int, AssignedLane>{};
  int? until;
  void flush() {
    if (group.isEmpty) return;
    final count = group.values.reduce(max) + 1;
    group.forEach(
      (i, lane) => result[i] = (event: events[i], lane: lane, lanes: count),
    );
    group.clear();
  }

  for (final (i, e) in order) {
    if (until != null && e.start >= until) {
      flush();
      until = null;
    }
    final taken = {
      for (final entry in group.entries)
        if (events[entry.key].end > e.start) entry.value,
    };
    int lane = 0;
    while (taken.contains(lane)) {
      lane++;
    }
    group[i] = lane;
    until = max(until ?? e.end, e.end);
  }
  flush();
  return List.generate(events.length, (i) => result[i]!);
}

class _EventTile extends StatelessWidget {
  const _EventTile({
    required this.title,
    required this.interval,
    this.subtitle,
    this.meta,
    this.accent,
    this.onTap,
  });
  final Widget title;
  final String interval;
  final Widget? subtitle, meta;
  final Color? accent;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context), styles = Theme.of(context);
    return Semantics(
      label: interval,
      button: onTap != null,
      child: Material(
        color: styles.colorScheme.surfaceContainer,
        child: InkWell(
          onTap: onTap,
          child: Container(
            alignment: AlignmentDirectional.centerStart,
            padding: EdgeInsets.symmetric(horizontal: theme.smallGap),
            decoration: BoxDecoration(
              border: BorderDirectional(
                start: BorderSide(
                  color: accent ?? styles.colorScheme.primary,
                  width: theme.dotOffset,
                ),
              ),
            ),
            child: FittedBox(
              fit: BoxFit.scaleDown,
              alignment: AlignmentDirectional.centerStart,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  DefaultTextStyle.merge(
                    style: styles.textTheme.labelLarge,
                    child: title,
                  ),
                  ?subtitle,
                  ?meta,
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class ClassSchedule extends StatelessWidget {
  const ClassSchedule({
    super.key,
    required this.events,
    this.weekStartsOn = 1,
    this.dayHours = (8, 18),
    this.cellHeight = 60,
    this.showWeekendCols = true,
    this.locale,
    this.onEventClick,
    this.onSlotClick,
  }) : assert(cellHeight > 0);
  final List<ScheduleEvent> events;
  final int weekStartsOn;
  final (int, int) dayHours;
  final double cellHeight;
  final bool showWeekendCols;
  final String? locale;
  final ValueChanged<ScheduleEvent>? onEventClick;
  final ValueChanged<ScheduleSlot>? onSlotClick;
  @override
  Widget build(BuildContext context) {
    unawaited(initializeDateFormatting());
    final theme = MoleculeTheme.of(context), styles = Theme.of(context);
    final first = dayHours.$1.clamp(0, 23),
        last = dayHours.$2.clamp(first + 1, 24);
    final height = (last - first) * cellHeight;
    final days = List.generate(
      7,
      (i) => (weekStartsOn + i) % 7,
    ).where((d) => showWeekendCols || d != 0 && d != 6);
    final width = theme.largeGap * 5;
    final fmt = DateFormat.E(dateLocale(locale ?? translations.locale));
    Widget column(int day) {
      final label = fmt.format(DateTime.utc(2023, 1, 1 + day));
      final lanes = assignLanes(events.where((e) => e.weekday == day).toList());
      return SizedBox(
        width: width,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Semantics(
              header: true,
              child: Text(label, style: styles.textTheme.labelLarge),
            ),
            SizedBox(
              height: height,
              child: Stack(
                children: [
                  for (int h = first; h < last; h++)
                    Positioned(
                      top: (h - first) * cellHeight,
                      height: cellHeight,
                      left: 0,
                      right: 0,
                      child: Semantics(
                        label: onSlotClick == null
                            ? null
                            : t(
                                'classSchedule.aria.slot',
                                values: {
                                  'weekday': label,
                                  'time': formatHourLabel(h * 60),
                                },
                                defaultValue:
                                    'Empty slot, {{weekday}} {{time}}',
                              ),
                        button: onSlotClick != null,
                        child: InkWell(
                          onTap: onSlotClick == null
                              ? null
                              : () =>
                                    onSlotClick!((weekday: day, start: h * 60)),
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              border: Border.all(color: styles.dividerColor),
                            ),
                          ),
                        ),
                      ),
                    ),
                  for (final (:event, :lane, :lanes) in lanes)
                    if (min(event.end, last * 60) >
                        max(event.start, first * 60))
                      Positioned(
                        left: lane * width / lanes,
                        width: width / lanes,
                        top:
                            (max(event.start, first * 60) - first * 60) *
                            cellHeight /
                            60,
                        height:
                            (min(event.end, last * 60) -
                                max(event.start, first * 60)) *
                            cellHeight /
                            60,
                        child: _EventTile(
                          title: event.title,
                          subtitle: event.subtitle,
                          meta: event.meta,
                          accent: event.accentColor,
                          onTap: onEventClick == null
                              ? null
                              : () => onEventClick!(event),
                          interval: t(
                            'classSchedule.aria.event',
                            values: {
                              'weekday': label,
                              'start': formatHourLabel(event.start),
                              'end': formatHourLabel(event.end),
                            },
                            defaultValue: '{{weekday}} {{start}} – {{end}}',
                          ),
                        ),
                      ),
                ],
              ),
            ),
          ],
        ),
      );
    }

    return Semantics(
      container: true,
      label: t(
        'classSchedule.aria.region',
        defaultValue: 'Weekly class schedule',
      ),
      child: SingleChildScrollView(
        child: SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(' ', style: styles.textTheme.labelLarge),
                  for (int h = first; h < last; h++)
                    SizedBox(
                      height: cellHeight,
                      width: theme.largeGap * 3,
                      child: Text(formatHourLabel(h * 60)),
                    ),
                ],
              ),
              for (final day in days) column(day),
            ],
          ),
        ),
      ),
    );
  }
}

class DayTimelineEvent {
  const DayTimelineEvent({
    required this.id,
    required this.title,
    required this.startHour,
    required this.endHour,
    this.subtitle,
    this.accentColor,
    this.onTap,
  });
  final String id, title;
  final double startHour, endHour;
  final Widget? subtitle;
  final Color? accentColor;
  final VoidCallback? onTap;
}

class DayTimeline extends StatelessWidget {
  const DayTimeline({
    super.key,
    required this.events,
    this.startHour = 0,
    this.endHour = 24,
    this.pxPerHour = 60,
    this.showAxisLabels = true,
  }) : assert(pxPerHour > 0);
  final List<DayTimelineEvent> events;
  final double startHour, endHour, pxPerHour;
  final bool showAxisLabels;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final start = startHour.clamp(0.0, 24.0),
        end = max(start + 1, min(endHour, 24.0));
    final axis = showAxisLabels ? theme.largeGap * 3 : 0.0;
    Widget event(DayTimelineEvent e) {
      final until = max(e.startHour + .25, e.endHour);
      return PositionedDirectional(
        top: (e.startHour - start) * pxPerHour,
        start: axis,
        end: 0,
        height: max(theme.largeGap, (until - e.startHour) * pxPerHour),
        child: _EventTile(
          title: ExcludeSemantics(child: Text(e.title)),
          subtitle: e.subtitle,
          accent: e.accentColor,
          onTap: e.onTap,
          interval: t(
            'dayTimeline.event',
            values: {
              'title': e.title,
              'start': formatHour(e.startHour),
              'end': formatHour(until),
            },
            defaultValue: '{{title}} from {{start}} to {{end}}',
          ),
        ),
      );
    }

    return Semantics(
      container: true,
      label: t('dayTimeline.group', defaultValue: 'Day timeline'),
      child: SingleChildScrollView(
        child: SizedBox(
          height: (end - start) * pxPerHour,
          child: Stack(
            children: [
              for (int h = start.ceil(); h < end; h++)
                PositionedDirectional(
                  top: (h - start) * pxPerHour,
                  start: 0,
                  end: 0,
                  child: Row(
                    children: [
                      if (showAxisLabels)
                        SizedBox(width: axis, child: Text(formatHour(h))),
                      const Expanded(child: Divider()),
                    ],
                  ),
                ),
              for (final e in events) event(e),
            ],
          ),
        ),
      ),
    );
  }
}
