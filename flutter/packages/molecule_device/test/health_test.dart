import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:health/health.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/native_health.dart';

class _Store extends Fake implements Health {
  int configured = 0;
  Map<HealthDataType, HealthDataAccess> access = {};
  final calls = <Invocation>[];
  @override
  Future<void> configure() async {
    configured++;
  }

  @override
  bool isDataTypeAvailable(HealthDataType type) => type == HealthDataType.WATER;
  @override
  Future<bool> requestAuthorization(
    List<HealthDataType> types, {
    List<HealthDataAccess>? permissions,
  }) async {
    access = Map.fromIterables(types, permissions!);
    return true;
  }

  @override
  dynamic noSuchMethod(Invocation i) {
    calls.add(i);
    if (i.memberName == #getHealthDataFromTypes) {
      final day = DateTime.utc(2025, 5);
      return Future.value([
        for (int hour in [1, 3, 2])
          HealthDataPoint(
            uuid: 'point-$hour',
            value: NumericHealthValue(numericValue: hour / 10),
            type: HealthDataType.WATER,
            unit: HealthDataUnit.LITER,
            dateFrom: day.add(Duration(hours: hour)),
            dateTo: day.add(Duration(hours: hour, minutes: 1)),
            sourcePlatform: HealthPlatformType.googleHealthConnect,
            sourceDeviceId: 'demo',
            sourceId: 'demo',
            sourceName: 'water',
          ),
      ]);
    }
    if ([
      #delete,
      #writeWorkoutData,
      #writeHealthData,
      #hasPermissions,
    ].contains(i.memberName))
      return Future.value(true);
    return super.noSuchMethod(i);
  }
}

void main() {
  final date = DateTime.utc(2025, 5, 1);
  HealthRange span(int a, int b) => HealthRange(
    date.add(Duration(minutes: a)),
    date.add(Duration(minutes: b)),
  );
  test('health combines overlapping permissions, queries in date order and converts store volumes both ways', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    addTearDown(() {
      debugDefaultTargetPlatformOverride = null;
      reset();
    });
    final store = _Store();
    bond(healthBond, NativeHealth(store: store));
    final api = getProvider(healthBond);
    expect(api.available, {HealthMetric.water});
    await api.authorize(
      {HealthMetric.distance, HealthMetric.weight},
      write: {HealthMetric.bodyMass, HealthMetric.water},
    );
    expect(store.access, {
      HealthDataType.DISTANCE_DELTA: HealthDataAccess.READ,
      HealthDataType.WEIGHT: HealthDataAccess.READ_WRITE,
      HealthDataType.WATER: HealthDataAccess.WRITE,
    });
    expect(await api.authorized(HealthMetric.water, write: true), isTrue);
    final range = HealthRange.today(date);
    final rows = await api.samples(HealthMetric.water, range, limit: 2);
    expect(rows.map((s) => s.value), [300, 200]);
    expect(rows.first.device, 'demo');
    expect(await api.write(rows.last), isTrue);
    expect(store.calls.last.namedArguments[#value], .2);
    expect(
      await api.writeWorkout(
        HealthWorkoutActivityType.WALKING,
        range,
        kcal: 200,
        meters: 800,
      ),
      isTrue,
    );
    expect(store.calls.last.namedArguments[#totalDistance], 800);
    expect(await api.delete(HealthMetric.water, range), isTrue);
    expect(store.calls.last.namedArguments[#endTime], range.end);
    expect(store.configured, 1);
  });
  test('health range boundaries and unit conversions preserve calendar days, values and statistical units', () {
    final now = DateTime.utc(2024, 3, 1, 1, 2);
    expect(HealthRange.lastDays(1, now).start, DateTime.utc(2024, 2, 29, 1, 2));
    expect(HealthRange.today(now).end, DateTime.utc(2024, 3, 2));
    expect(() => HealthRange(now, now), throwsArgumentError);
    expect(HealthMetric.height.fromStore(1.75), 175);
    expect(HealthMetric.sodium.toStore(300), .3);
    expect(formatHealthDuration(3660), '1h 1m');
    expect(formatHealthDuration(double.nan), '0m');
    final values = [
      for (double v in [10.0, 20.0, 30.0])
        HealthSample(HealthMetric.steps, v, span(0, 1)),
    ];
    expect(HealthSample.statistics(values), (
      sum: 60.0,
      count: 3,
      min: 10.0,
      max: 30.0,
      average: 20.0,
    ));
    expect(HealthSample.statistics([]).average, isNull);
    expect(
      () => HealthSample.statistics([
        ...values,
        HealthSample(HealthMetric.weight, 2, span(0, 1)),
      ]),
      throwsArgumentError,
    );
  });
  test('health sleep sessions merge overlapping intervals, exclude awake time and separate nights', () {
    final sessions = SleepSession.group([
      HealthSample(HealthMetric.sleepInBed, 480, span(0, 480)),
      HealthSample(HealthMetric.sleepRem, 40, span(105, 145)),
      HealthSample(HealthMetric.sleepAsleep, 360, span(60, 420)),
      HealthSample(HealthMetric.sleepDeep, 120, span(180, 300)),
      HealthSample(HealthMetric.sleepAwake, 60, span(420, 480)),
      HealthSample(HealthMetric.sleepCore, 80, span(1440, 1520)),
    ]);
    expect(sessions.length, 2);
    expect(sessions.first.timeInBed, 480);
    expect(sessions.first.timeAsleep, 360);
    expect(sessions.first.efficiency, .75);
    expect(sessions.last.efficiency, 1);
    expect(sleepEfficiency(8, 0), 0);
  });
}
