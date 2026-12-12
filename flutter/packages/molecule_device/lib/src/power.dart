import 'dart:async';

import 'package:battery_plus/battery_plus.dart';
import 'package:flutter/services.dart';
import 'package:molecule_core/molecule_core.dart';

import 'transitions.dart';

const batteryBond = Bond<PowerProvider>('battery');

abstract interface class PowerProvider {
  Future<PowerStatus> status();
  Stream<PowerStatus> get changes;
}

class PowerStatus {
  const PowerStatus(
    this.level,
    this.state, {
    this.lowPowerMode,
    this.chargingTime,
    this.dischargingTime,
  }) : assert(level >= 0 && level <= 1);
  final double level;
  final String state;
  final bool? lowPowerMode;
  final Duration? chargingTime, dischargingTime;
  bool isAboveThreshold(double minimum) => level > minimum;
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

typedef BatteryChange = ({
  PowerStatus previous,
  PowerStatus current,
  bool levelChanged,
  bool chargingChanged,
});
typedef BatteryCapabilities = ({
  bool supported,
  bool hasChargingState,
  bool hasLowPowerMode,
  bool hasChargingTime,
  bool hasDischargingTime,
});

String formatRemainingTime(num seconds) {
  if (!seconds.isFinite || seconds < 0)
    return t('battery.remainingUnknown', defaultValue: 'Unknown');
  final hours = seconds ~/ 3600, minutes = seconds.remainder(3600) ~/ 60;
  return hours > 0
      ? t(
          'battery.remainingTime',
          values: {'hours': hours, 'minutes': minutes},
          defaultValue: '{{hours}}h {{minutes}}m',
        )
      : t(
          'battery.remainingMinutes',
          values: {'minutes': minutes},
          defaultValue: '{{minutes}}m',
        );
}

extension BatteryMonitoring on PowerProvider {
  Future<double> getLevel() async => (await status()).level;
  Future<bool> isCharging() async => (await status()).isCharging;
  Future<bool> isLowPowerMode() async => (await status()).lowPowerMode ?? false;
  Future<bool> canExecute([double minimum = .2]) async =>
      (await getLevel()) >= minimum;
  Future<BatteryCapabilities> getCapabilities() async {
    PowerStatus? current;
    try {
      current = await status();
    } on MissingPluginException {
      current = null;
    } on UnsupportedError {
      current = null;
    } on PlatformException {
      current = null;
    }
    return (
      supported: current != null,
      hasChargingState: current != null && current.state != 'unknown',
      hasLowPowerMode: current?.lowPowerMode != null,
      hasChargingTime: current?.chargingTime != null,
      hasDischargingTime: current?.dischargingTime != null,
    );
  }

  Stream<BatteryChange> get events => transitions(status, changes)
      .where((pair) {
        final (:current, :previous) = pair;
        return previous.level != current.level ||
            previous.state != current.state ||
            previous.lowPowerMode != current.lowPowerMode ||
            previous.chargingTime != current.chargingTime ||
            previous.dischargingTime != current.dischargingTime;
      })
      .map(
        (pair) => (
          previous: pair.previous,
          current: pair.current,
          levelChanged: pair.previous.level != pair.current.level,
          chargingChanged: pair.previous.isCharging != pair.current.isCharging,
        ),
      );
  StreamSubscription<BatteryChange> onChange(
    void Function(BatteryChange) callback,
  ) => events.listen(callback);
  StreamSubscription<bool> onChargingChange(void Function(bool) callback) =>
      events
          .where((e) => e.chargingChanged)
          .map((e) => e.current.isCharging)
          .listen(callback);
  StreamSubscription<double> onLow(
    void Function(double) callback, {
    double threshold = .2,
  }) => events
      .where(
        (e) => e.previous.level >= threshold && e.current.level < threshold,
      )
      .map((e) => e.current.level)
      .listen(callback);
  StreamSubscription<double> onCritical(
    void Function(double) callback, {
    double threshold = .05,
  }) => onLow(callback, threshold: threshold);
}
