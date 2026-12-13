import 'dart:async';

import 'package:flutter/services.dart';
import 'package:intl/intl.dart' show NumberFormat;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum PriceSize { small, medium, large, extraLarge }

String formatCurrency(
  num amount, {
  String currency = 'USD',
  String? locale,
  bool compact = false,
}) {
  if (!amount.isFinite) return '';
  final code = numberLocale(locale ?? translations.locale);
  if (compact) {
    final format =
        NumberFormat.compactSimpleCurrency(locale: code, name: currency)
          ..minimumFractionDigits = 0
          ..maximumFractionDigits = 1;
    return format.format(amount);
  }
  return NumberFormat.simpleCurrency(
    locale: code,
    name: currency,
  ).format(amount);
}

class CurrencyDisplay extends StatelessWidget {
  const CurrencyDisplay({
    super.key,
    required this.amount,
    this.originalAmount,
    this.currency = 'USD',
    this.locale,
    this.size = PriceSize.medium,
    this.compact = false,
    this.showSavings = true,
    this.savingsLabel,
  });
  final num amount;
  final num? originalAmount;
  final String currency;
  final String? locale;
  final PriceSize size;
  final bool compact, showSavings;
  final String Function(num, int)? savingsLabel;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final theme = MoleculeTheme.of(context);
      final styles = Theme.of(context).textTheme;
      final original = originalAmount;
      final discounted =
          original != null &&
          amount.isFinite &&
          original.isFinite &&
          original > amount;
      final saved = discounted ? original - amount : 0;
      final percent = discounted && original > 0
          ? (saved / original * 100).round()
          : 0;
      String display(num value) => formatCurrency(
        value,
        currency: currency,
        locale: locale,
        compact: compact,
      );
      return Wrap(
        spacing: theme.smallGap,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(
            display(amount),
            style: switch (size) {
              PriceSize.small => styles.labelMedium,
              PriceSize.medium => styles.titleMedium,
              PriceSize.large => styles.titleLarge,
              PriceSize.extraLarge => styles.headlineLarge,
            },
          ),
          if (discounted) ...[
            Text(
              display(original),
              style: styles.bodySmall?.copyWith(
                decoration: TextDecoration.lineThrough,
              ),
            ),
            if (showSavings)
              Text(
                savingsLabel?.call(saved, percent) ?? '−$percent%',
                style: styles.labelSmall,
              ),
          ],
        ],
      );
    },
  );
}

enum CountdownFormat { compact, long, colon }

class CountdownState {
  CountdownState(DateTime target, DateTime now)
    : msRemaining = target.isAfter(now)
          ? target.difference(now).inMilliseconds
          : 0;
  final int msRemaining;
  bool get expired => msRemaining == 0;
  int get days => msRemaining ~/ Duration.millisecondsPerDay;
  int get hours => msRemaining ~/ Duration.millisecondsPerHour % 24;
  int get minutes => msRemaining ~/ Duration.millisecondsPerMinute % 60;
  int get seconds => msRemaining ~/ 1000 % 60;
  String display(CountdownFormat format) {
    final parts = [days, hours, minutes, seconds];
    if (format == CountdownFormat.colon)
      return parts.map((v) => v.toString().padLeft(2, '0')).join(':');
    const units = ['day', 'hour', 'minute', 'second'];
    final values = <String>[];
    for (final (i, n) in parts.indexed) {
      final unit = units[i];
      if (format == CountdownFormat.compact) {
        if (n != 0 || values.isNotEmpty || i == 3)
          values.add(
            t(
              'countdown.$unit.short',
              values: {'n': n},
              defaultValue: '{{n}}${unit[0]}',
            ),
          );
      } else if (n != 0 || i == 3) {
        values.add(
          t(
            'countdown.$unit.${n == 1 ? 'one' : 'other'}',
            values: {'n': n},
            defaultValue: '{{n}} $unit${n == 1 ? '' : 's'}',
          ),
        );
      }
    }
    return values.join(' ');
  }
}

class Countdown extends StatefulWidget {
  const Countdown({
    super.key,
    required this.target,
    this.format = CountdownFormat.compact,
    this.render,
    this.expired,
    this.now = DateTime.now,
    this.tick = const Duration(seconds: 1),
  });
  final DateTime target;
  final DateTime Function() now;
  final Duration tick;
  final CountdownFormat format;
  final Widget Function(CountdownState)? render;
  final Widget? expired;
  @override
  State<Countdown> createState() => _TimerState();
}

class _TimerState extends State<Countdown> {
  Timer? _timer;
  late CountdownState _state;
  void _sync() {
    _timer?.cancel();
    _state = CountdownState(widget.target, widget.now());
    if (!_state.expired) {
      final left = Duration(milliseconds: _state.msRemaining);
      _timer = Timer(
        widget.tick > Duration.zero && widget.tick < left ? widget.tick : left,
        () => setState(_sync),
      );
    }
  }

  @override
  void initState() {
    super.initState();
    _sync();
  }

  @override
  void didUpdateWidget(Countdown old) {
    super.didUpdateWidget(old);
    _sync();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => _state.expired && widget.expired != null
        ? widget.expired!
        : widget.render?.call(_state) ?? Text(_state.display(widget.format)),
  );
}

double clampStep(double value, double min, double max, double step) {
  if (!value.isFinite) return min;
  final bounded = value.clamp(min, max);
  if (step <= 0 || !step.isFinite) return bounded.toDouble();
  final snapped = (min + ((bounded - min) / step).round() * step).clamp(
    min,
    max,
  );
  final places = step.toString().split('.');
  if (step.toString().contains('e'))
    return double.parse(snapped.toStringAsPrecision(12));
  return double.parse(
    snapped.toStringAsFixed(
      places.length == 1 ? 0 : places.last.length.clamp(0, 12),
    ),
  );
}

class AdjustmentSlider extends StatelessWidget {
  const AdjustmentSlider({
    super.key,
    required this.label,
    required this.value,
    required this.onChange,
    this.min = -100,
    this.max = 100,
    this.step = 1,
    this.bipolar = true,
    this.unit = '',
    this.format,
    this.onReset,
  }) : assert(max > min);
  final String label, unit;
  final double min, max, step, value;
  final bool bipolar;
  final ValueChanged<double> onChange;
  final VoidCallback? onReset;
  final String Function(double)? format;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    String display(double n) =>
        format?.call(n) ??
        '${n.toString().replaceFirst(RegExp(r'\.0$'), '')}$unit';
    void emit(double n) => onChange(clampStep(n, min, max, step));
    void reset() => onReset != null ? onReset!() : emit(bipolar ? 0 : min);
    final shown = value.isFinite ? value.clamp(min, max) : min;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Row(
          spacing: theme.smallGap,
          children: [
            Expanded(child: Text(label)),
            Text(display(shown)),
            IconButton(
              tooltip: t(
                'adjustmentSlider.reset.aria',
                values: {'label': label},
                defaultValue: 'Reset {{label}}',
              ),
              onPressed: reset,
              icon: const Icon(Icons.restart_alt),
            ),
          ],
        ),
        CallbackShortcuts(
          bindings: {
            for (final key in [
              LogicalKeyboardKey.arrowRight,
              LogicalKeyboardKey.arrowUp,
            ])
              SingleActivator(key, shift: true): () => emit(shown + step * 10),
            for (final key in [
              LogicalKeyboardKey.arrowLeft,
              LogicalKeyboardKey.arrowDown,
            ])
              SingleActivator(key, shift: true): () => emit(shown - step * 10),
          },
          child: GestureDetector(
            onDoubleTap: reset,
            child: Stack(
              alignment: Alignment.center,
              children: [
                if (bipolar && min < 0 && max > 0)
                  Align(
                    alignment: AlignmentDirectional(
                      -2 * min / (max - min) - 1,
                      0,
                    ),
                    child: Icon(Icons.vertical_align_center, size: theme.gap),
                  ),
                Semantics(
                  label: label,
                  child: Slider(
                    value: shown,
                    min: min,
                    max: max,
                    divisions: step > 0 && step <= max - min
                        ? ((max - min) / step).round()
                        : null,
                    semanticFormatterCallback: display,
                    onChanged: emit,
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}
