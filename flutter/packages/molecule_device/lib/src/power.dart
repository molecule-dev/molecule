import 'dart:async';

import 'package:battery_plus/battery_plus.dart';
import 'package:flutter/services.dart';
import 'package:molecule_core/molecule_core.dart';

const batteryBond = Bond<PowerProvider>('battery');

abstract interface class PowerProvider {
  Future<PowerStatus> status();
  Stream<PowerStatus> get changes;
}

class PowerStatus {
  const PowerStatus(this.level, this.state, {this.lowPowerMode})
    : assert(level >= 0 && level <= 1);
  final double level;
  final String state;
  final bool? lowPowerMode;
  bool get isCharging => state == 'charging';
  bool get isLow => level < .2;
  bool get isCritical => level < .05;
  int get percentage => (level * 100).round();
  String get levelText => '$percentage%';
  String get icon => isCharging
      ? 'battery-charging'
      : switch (percentage) {
          >= 90 => 'battery-full',
          >= 75 => 'battery-three-quarters',
          >= 50 => 'battery-half',
          >= 25 => 'battery-quarter',
          _ => 'battery-empty',
        };
  String get description => t(
    'battery.$state',
    defaultValue: switch (state) {
      'charging' => 'Charging',
      'discharging' => 'On Battery',
      'full' => 'Fully Charged',
      'not-charging' => 'Not Charging',
      _ => 'Unknown',
    },
  );
}

class NativePower implements PowerProvider {
  NativePower({this.interval = const Duration(seconds: 30)});
  final Duration interval;
  final _battery = Battery();
  @override
  Future<PowerStatus> status() async {
    final level = await _battery.batteryLevel;
    final state = await _battery.batteryState;
    bool? mode;
    try {
      mode = await _battery.isInBatterySaveMode;
    } on UnsupportedError {
      mode = null;
    } on MissingPluginException {
      mode = null;
    }
    return PowerStatus(
      level / 100,
      state.name == 'connectedNotCharging' ? 'not-charging' : state.name,
      lowPowerMode: mode,
    );
  }

  @override
  Stream<PowerStatus> get changes => Stream.periodic(interval, (_) => status())
      .asyncMap((v) => v)
      .distinct(
        (a, b) =>
            a.level == b.level &&
            a.state == b.state &&
            a.lowPowerMode == b.lowPowerMode,
      );
}

extension PowerActions on PowerProvider {
  Future<bool> waitForLevel(
    double target, {
    Duration? timeout,
    Duration interval = const Duration(seconds: 5),
  }) async {
    final clock = Stopwatch()..start();
    while (true) {
      if ((await status()).level >= target) return true;
      if (timeout != null && clock.elapsed >= timeout) return false;
      await Future<void>.delayed(interval);
    }
  }

  Future<T?> execute<T>(
    FutureOr<T> Function() task, {
    double minimum = .2,
    FutureOr<T> Function()? fallback,
  }) async {
    if ((await status()).level >= minimum) return await task();
    return await fallback?.call();
  }

  Stream<double> below(double threshold) =>
      changes.where((s) => s.level < threshold).map((s) => s.level);
}
