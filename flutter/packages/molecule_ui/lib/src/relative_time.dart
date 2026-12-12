import 'dart:async';

import 'package:intl/date_symbol_data_local.dart';

import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

DateTime? _date(Object input) => switch (input) {
  DateTime d => d,
  String s => DateTime.tryParse(s),
  num n when n.isFinite && n.abs() <= 8640000000000000 =>
    DateTime.fromMillisecondsSinceEpoch(n.toInt()),
  _ => null,
};

String formatRelativeTime(
  Object input, {
  Object? now,
  String? locale,
  RelativeStyle style = RelativeStyle.long,
}) {
  final date = _date(input), current = _date(now ?? DateTime.now());
  if (date == null || current == null) return '';
  final seconds =
      ((date.millisecondsSinceEpoch - current.millisecondsSinceEpoch) / 1000 +
              .5)
          .floor();
  final unit = TimeUnit.values.reversed.firstWhere(
    (u) => u != TimeUnit.quarter && seconds.abs() >= u.ms ~/ 1000,
    orElse: () => TimeUnit.second,
  );
  return relativeTime(
    Duration(seconds: seconds),
    locale ?? translations.locale,
    unit: unit,
    style: style,
  );
}

class RelativeTime extends StatefulWidget {
  const RelativeTime(
    this.date, {
    super.key,
    this.locale,
    this.titleLocale,
    this.style = RelativeStyle.long,
    this.refresh = const Duration(minutes: 1),
    this.clock = DateTime.now,
  });
  final Object date;
  final String? locale, titleLocale;
  final RelativeStyle style;
  final Duration refresh;
  final DateTime Function() clock;
  @override
  State<RelativeTime> createState() => _RelativeTimeState();
}

class _RelativeTimeState extends State<RelativeTime> {
  Timer? _timer;
  void _schedule() {
    _timer?.cancel();
    if (widget.refresh > Duration.zero)
      _timer = Timer.periodic(widget.refresh, (_) => setState(() {}));
  }

  @override
  void initState() {
    super.initState();
    unawaited(initializeDateFormatting());
    _schedule();
  }

  @override
  void didUpdateWidget(RelativeTime oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.refresh != widget.refresh) _schedule();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final date = _date(widget.date);
      if (date == null) return const Text('');
      final text = Text(
        formatRelativeTime(
          date,
          now: widget.clock(),
          locale: widget.locale,
          style: widget.style,
        ),
      );
      if (widget.titleLocale == null) return text;
      final locale = dateLocale(widget.titleLocale!);
      return Tooltip(
        message: DateFormat.yMMMMEEEEd(locale).add_jm().format(date.toLocal()),
        child: text,
      );
    },
  );
}
