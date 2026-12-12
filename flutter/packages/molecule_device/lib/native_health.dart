import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:health/health.dart';
import 'package:molecule_core/molecule_core.dart';

export 'package:health/health.dart'
    show HealthWorkoutActivityType, WorkoutHealthValue, HealthDataPoint;

enum HealthMetric {
  steps(HealthDataType.STEPS, 'count'),
  distance(HealthDataType.DISTANCE_WALKING_RUNNING, 'm'),
  activeEnergy(HealthDataType.ACTIVE_ENERGY_BURNED, 'kcal'),
  basalEnergy(HealthDataType.BASAL_ENERGY_BURNED, 'kcal'),
  flights(HealthDataType.FLIGHTS_CLIMBED, 'count'),
  exerciseTime(HealthDataType.EXERCISE_TIME, 'min'),
  standTime(HealthDataType.APPLE_STAND_TIME, 'min'),
  moveMinutes(HealthDataType.APPLE_MOVE_TIME, 'min'),
  weight(HealthDataType.WEIGHT, 'kg'),
  height(HealthDataType.HEIGHT, 'cm', 100),
  bodyMass(HealthDataType.WEIGHT, 'kg'),
  bodyFat(HealthDataType.BODY_FAT_PERCENTAGE, '%'),
  bmi(HealthDataType.BODY_MASS_INDEX, 'kg/m²'),
  leanBodyMass(HealthDataType.LEAN_BODY_MASS, 'kg'),
  waistCircumference(HealthDataType.WAIST_CIRCUMFERENCE, 'cm', 100),
  heartRate(HealthDataType.HEART_RATE, 'bpm'),
  restingHeartRate(HealthDataType.RESTING_HEART_RATE, 'bpm'),
  heartRateVariability(HealthDataType.HEART_RATE_VARIABILITY_SDNN, 'ms'),
  bloodPressureSystolic(HealthDataType.BLOOD_PRESSURE_SYSTOLIC, 'mmHg'),
  bloodPressureDiastolic(HealthDataType.BLOOD_PRESSURE_DIASTOLIC, 'mmHg'),
  respiratoryRate(HealthDataType.RESPIRATORY_RATE, 'breaths/min'),
  oxygenSaturation(HealthDataType.BLOOD_OXYGEN, '%'),
  bodyTemperature(HealthDataType.BODY_TEMPERATURE, '°C'),
  bloodGlucose(HealthDataType.BLOOD_GLUCOSE, 'mg/dL'),
  sleepAnalysis(HealthDataType.SLEEP_SESSION, 'min'),
  sleepInBed(HealthDataType.SLEEP_IN_BED, 'min'),
  sleepAsleep(HealthDataType.SLEEP_ASLEEP, 'min'),
  sleepAwake(HealthDataType.SLEEP_AWAKE, 'min'),
  sleepRem(HealthDataType.SLEEP_REM, 'min'),
  sleepDeep(HealthDataType.SLEEP_DEEP, 'min'),
  sleepCore(HealthDataType.SLEEP_LIGHT, 'min'),
  water(HealthDataType.WATER, 'mL', 1000),
  caffeine(HealthDataType.DIETARY_CAFFEINE, 'mg', 1000),
  calories(HealthDataType.DIETARY_ENERGY_CONSUMED, 'kcal'),
  protein(HealthDataType.DIETARY_PROTEIN_CONSUMED, 'g'),
  carbohydrates(HealthDataType.DIETARY_CARBS_CONSUMED, 'g'),
  fat(HealthDataType.DIETARY_FATS_CONSUMED, 'g'),
  fiber(HealthDataType.DIETARY_FIBER, 'g'),
  sugar(HealthDataType.DIETARY_SUGAR, 'g'),
  sodium(HealthDataType.DIETARY_SODIUM, 'mg', 1000),
  workout(HealthDataType.WORKOUT, 'min'),
  mindfulMinutes(HealthDataType.MINDFULNESS, 'min');

  const HealthMetric(this._type, this.unit, [this.factor = 1]);
  final HealthDataType _type;
  final String unit;
  final double factor;
  HealthDataType get type {
    if (defaultTargetPlatform == TargetPlatform.android) {
      if (this == distance) return HealthDataType.DISTANCE_DELTA;
      if (this == heartRateVariability)
        return HealthDataType.HEART_RATE_VARIABILITY_RMSSD;
    }
    return _type;
  }

  double fromStore(num value) => value * factor;
  double toStore(num value) => value / factor;
}

class HealthRange {
  HealthRange(this.start, this.end) {
    if (!start.isBefore(end)) throw ArgumentError('Invalid health interval');
  }
  final DateTime start, end;
  factory HealthRange.today([DateTime? clock]) {
    final d = clock ?? DateTime.now();
    final date = d.isUtc ? DateTime.utc : DateTime.new;
    return HealthRange(
      date(d.year, d.month, d.day),
      date(d.year, d.month, d.day + 1),
    );
  }
  factory HealthRange.lastDays(int days, [DateTime? clock]) {
    final d = clock ?? DateTime.now();
    final date = d.isUtc ? DateTime.utc : DateTime.new;
    return HealthRange(
      date(
        d.year,
        d.month,
        d.day - days,
        d.hour,
        d.minute,
        d.second,
        d.millisecond,
        d.microsecond,
      ),
      d,
    );
  }
}

class HealthSample {
  HealthSample(
    this.metric,
    this.value,
    this.range, {
    this.source,
    this.device,
    this.metadata,
  }) {
    if (!value.isFinite) throw ArgumentError.value(value);
  }
  final HealthMetric metric;
  final double value;
  final HealthRange range;
  final String? source, device;
  final Map<String, dynamic>? metadata;
  static ({int count, double? sum, double? average, double? min, double? max})
  statistics(List<HealthSample> samples) {
    if (samples.isEmpty)
      return (count: 0, sum: null, average: null, min: null, max: null);
    if (samples.any((s) => s.metric != samples.first.metric))
      throw ArgumentError('Mixed metrics');
    final values = samples.map((s) => s.value);
    final sum = values.reduce((a, b) => a + b);
    return (
      count: samples.length,
      sum: sum,
      average: sum / samples.length,
      min: values.reduce(math.min),
      max: values.reduce(math.max),
    );
  }
}

String formatHealthDuration(num seconds) {
  final total = seconds.isFinite && seconds > 0 ? seconds.floor() ~/ 60 : 0;
  return t(
    total >= 60 ? 'health.durationHoursMinutes' : 'health.durationMinutes',
    values: {'hours': total ~/ 60, 'minutes': total % 60},
    defaultValue: total >= 60 ? '{{hours}}h {{minutes}}m' : '{{minutes}}m',
  );
}

double sleepEfficiency(num asleep, num inBed) =>
    asleep.isFinite && inBed.isFinite && inBed > 0 ? asleep / inBed : 0;

class SleepSession {
  SleepSession(this.stages);
  final List<HealthSample> stages;
  double _minutes(Iterable<HealthSample> samples) {
    final ranges = samples.map((s) => s.range).toList()
      ..sort((a, b) => a.start.compareTo(b.start));
    DateTime? last;
    int ms = 0;
    for (final r in ranges) {
      if (last != null && !r.end.isAfter(last)) continue;
      ms += r.end
          .difference(last != null && last.isAfter(r.start) ? last : r.start)
          .inMilliseconds;
      last = r.end;
    }
    return ms / 60000;
  }

  double get timeInBed => _minutes(stages);
  double get timeAsleep => _minutes(
    stages.where(
      (s) => const {
        HealthMetric.sleepAsleep,
        HealthMetric.sleepDeep,
        HealthMetric.sleepRem,
        HealthMetric.sleepCore,
      }.contains(s.metric),
    ),
  );
  double get efficiency => sleepEfficiency(timeAsleep, timeInBed);
  static List<SleepSession> group(List<HealthSample> data) {
    final result = <SleepSession>[];
    DateTime? end;
    for (final s
        in data.toList()
          ..sort((a, b) => a.range.start.compareTo(b.range.start))) {
      if (end == null ||
          s.range.start.difference(end) > const Duration(hours: 1))
        result.add(SleepSession([]));
      result.last.stages.add(s);
      if (end == null || s.range.end.isAfter(end)) end = s.range.end;
    }
    return result;
  }
}

abstract interface class HealthProvider {
  Future<bool> authorize(Set<HealthMetric> read, {Set<HealthMetric> write});
  Future<bool?> authorized(HealthMetric metric, {bool write});
  Future<List<HealthSample>> samples(
    HealthMetric metric,
    HealthRange range, {
    bool ascending,
    int? limit,
  });
  Future<bool> write(HealthSample sample);
  Future<List<SleepSession>> sleep(HealthRange range);
  Future<List<HealthDataPoint>> workouts(HealthRange range);
  Future<bool> writeWorkout(
    HealthWorkoutActivityType type,
    HealthRange range, {
    int? kcal,
    int? meters,
  });
  Future<bool> delete(HealthMetric metric, HealthRange range);
  Set<HealthMetric> get available;
}

const healthBond = Bond<HealthProvider>('health');

class NativeHealth implements HealthProvider {
  NativeHealth({Health? store}) : _store = store ?? Health();
  final Health _store;
  Future<void>? _ready;
  Future<void> _configure() => _ready ??= _store.configure();
  @override
  Set<HealthMetric> get available =>
      kIsWeb ||
          ![
            TargetPlatform.android,
            TargetPlatform.iOS,
          ].contains(defaultTargetPlatform)
      ? {}
      : HealthMetric.values
            .where((metric) => _store.isDataTypeAvailable(metric.type))
            .toSet();
  @override
  Future<bool> authorize(
    Set<HealthMetric> read, {
    Set<HealthMetric> write = const {},
  }) async {
    await _configure();
    final reads = read.map((e) => e.type).toSet(),
        writes = write.map((e) => e.type).toSet();
    final types = {...reads, ...writes}.toList();
    return _store.requestAuthorization(
      types,
      permissions: [
        for (final type in types)
          reads.contains(type)
              ? writes.contains(type)
                    ? HealthDataAccess.READ_WRITE
                    : HealthDataAccess.READ
              : HealthDataAccess.WRITE,
      ],
    );
  }

  @override
  Future<bool?> authorized(HealthMetric metric, {bool write = false}) async {
    await _configure();
    return _store.hasPermissions(
      [metric.type],
      permissions: [write ? HealthDataAccess.WRITE : HealthDataAccess.READ],
    );
  }

  @override
  Future<List<HealthSample>> samples(
    HealthMetric metric,
    HealthRange range, {
    bool ascending = false,
    int? limit,
  }) async {
    if (limit != null && limit < 0) throw ArgumentError.value(limit);
    await _configure();
    final points = await _store.getHealthDataFromTypes(
      types: [metric.type],
      startTime: range.start,
      endTime: range.end,
    );
    final values = <HealthSample>[];
    for (final point in points) {
      final value = point.value;
      if (value is! NumericHealthValue) continue;
      final end = point.dateTo.isAfter(point.dateFrom)
          ? point.dateTo
          : point.dateFrom.add(const Duration(milliseconds: 1));
      values.add(
        HealthSample(
          metric,
          metric.fromStore(value.numericValue),
          HealthRange(point.dateFrom, end),
          source: point.sourceName,
          device: point.sourceDeviceId,
          metadata: point.metadata,
        ),
      );
    }
    values.sort(
      (a, b) => ascending
          ? a.range.start.compareTo(b.range.start)
          : b.range.start.compareTo(a.range.start),
    );
    return values.take(limit ?? values.length).toList();
  }

  @override
  Future<bool> write(HealthSample sample) async {
    await _configure();
    return _store.writeHealthData(
      value: sample.metric.toStore(sample.value),
      type: sample.metric.type,
      startTime: sample.range.start,
      endTime: sample.range.end,
    );
  }

  @override
  Future<List<HealthDataPoint>> workouts(HealthRange range) async {
    await _configure();
    return _store.getHealthDataFromTypes(
      types: [HealthDataType.WORKOUT],
      startTime: range.start,
      endTime: range.end,
    );
  }

  @override
  Future<bool> writeWorkout(
    HealthWorkoutActivityType type,
    HealthRange range, {
    int? kcal,
    int? meters,
  }) async {
    await _configure();
    return _store.writeWorkoutData(
      activityType: type,
      start: range.start,
      end: range.end,
      totalEnergyBurned: kcal,
      totalDistance: meters,
    );
  }

  @override
  Future<List<SleepSession>> sleep(HealthRange range) async {
    final stages = <HealthSample>[];
    for (final type in available.where((e) => e.name.startsWith('sleep'))) {
      if (await authorized(type) != false)
        stages.addAll(await samples(type, range, ascending: true));
    }
    return SleepSession.group(stages);
  }

  @override
  Future<bool> delete(HealthMetric metric, HealthRange range) async {
    await _configure();
    return _store.delete(
      type: metric.type,
      startTime: range.start,
      endTime: range.end,
    );
  }
}
