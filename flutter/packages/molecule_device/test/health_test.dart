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
    expect(HealthRange.lastDays(1, now).start, DateTime.utc(2024, 2, 29));
    expect(HealthRange.lastDays(1, now).end, now);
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

  test('health exposes all 42 metrics, DataTypeGroups, units, platform mappings, capabilities, statistics, convenience helpers, and unbonded throws', () async {
    addTearDown(() {
      debugDefaultTargetPlatformOverride = null;
      reset();
    });

    // All 42 HealthMetric values have non-empty units via getUnitForType
    expect(HealthMetric.values, hasLength(42));
    for (final metric in HealthMetric.values) {
      expect(getUnitForType(metric), isNotEmpty);
      expect(getUnitForType(metric), metric.unit);
      expect(metric.fromStore(metric.toStore(42)), closeTo(42, 1e-9));
    }

    // DataTypeGroups completeness
    expect(DataTypeGroups.activity, hasLength(6));
    expect(DataTypeGroups.body, hasLength(5));
    expect(DataTypeGroups.vitals, hasLength(6));
    expect(DataTypeGroups.sleep, hasLength(6));
    expect(DataTypeGroups.nutrition, hasLength(6));

    // Platform-specific HealthDataType mappings (Android vs iOS)
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    expect(HealthMetric.distance.type, HealthDataType.DISTANCE_WALKING_RUNNING);
    expect(
      HealthMetric.heartRateVariability.type,
      HealthDataType.HEART_RATE_VARIABILITY_SDNN,
    );
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    expect(HealthMetric.distance.type, HealthDataType.DISTANCE_DELTA);
    expect(
      HealthMetric.heartRateVariability.type,
      HealthDataType.HEART_RATE_VARIABILITY_RMSSD,
    );

    // HealthRange.lastDays midnight alignment & safe clamping
    final noon = DateTime.utc(2025, 6, 15, 12, 30);
    expect(HealthRange.lastDays(7, noon).start, DateTime.utc(2025, 6, 8));
    expect(HealthRange.lastDays(0, noon).start, DateTime.utc(2025, 6, 15));
    expect(HealthRange.lastDays(-10, noon).start, DateTime.utc(2025, 6, 15));
    final exactMidnight = DateTime.utc(2025, 6, 15, 0, 0);
    expect(
      HealthRange.lastDays(0, exactMidnight).start,
      DateTime.utc(2025, 6, 14),
    );
    expect(HealthRange.lastDays(999999999, noon).start.isBefore(noon), isTrue);

    // Unbonded top-level helpers throw StateError
    await expectLater(getStepsToday(clock: noon), throwsStateError);
    await expectLater(getActiveEnergyToday(clock: noon), throwsStateError);
    await expectLater(getLastNightSleep(clock: noon), throwsStateError);

    // Bonded provider: queryStatistics, getStepsToday, getActiveEnergyToday, getLastNightSleep,
    // workouts, openHealthApp, getAuthorizationStatus, getCapabilities
    var healthAppOpened = 0;
    final store = _RichHealthStore();
    final provider = NativeHealth(
      store: store,
      openHealthAppHandler: () async => healthAppOpened++,
    );
    bond(healthBond, provider);

    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    final iosCaps = await provider.getCapabilities();
    expect(iosCaps.supported, isTrue);
    expect(iosCaps.platform, 'ios');
    expect(iosCaps.supportsBackgroundDelivery, isTrue);
    expect(iosCaps.readableTypes, contains(HealthMetric.steps));

    expect(
      await provider.getAuthorizationStatus(HealthMetric.steps),
      HealthAuthStatus.authorized,
    );
    store.permissionResult = false;
    expect(
      await provider.getAuthorizationStatus(HealthMetric.steps, write: true),
      HealthAuthStatus.denied,
    );
    store.permissionResult = null;
    expect(
      await provider.getAuthorizationStatus(HealthMetric.steps),
      HealthAuthStatus.notDetermined,
    );
    store.permissionResult = true;

    expect(await getStepsToday(clock: noon), 3500.0);
    expect(await getActiveEnergyToday(clock: noon), 420.0);
    final lastSleep = await getLastNightSleep(clock: noon);
    expect(lastSleep, isNotNull);
    expect(lastSleep!.timeAsleep, 360);

    final workoutList = await provider.workouts(HealthRange.today(noon));
    expect(workoutList, hasLength(1));

    await provider.openHealthApp();
    expect(healthAppOpened, 1);

    // Unsupported desktop platform
    debugDefaultTargetPlatformOverride = TargetPlatform.linux;
    expect(provider.available, isEmpty);
    expect((await provider.getCapabilities()).supported, isFalse);
    expect(
      await provider.getAuthorizationStatus(HealthMetric.steps),
      HealthAuthStatus.unsupported,
    );

    // Negative limit & non-finite sample validation
    await expectLater(
      provider.samples(HealthMetric.steps, HealthRange.today(noon), limit: -1),
      throwsArgumentError,
    );
    expect(
      () => HealthSample(
        HealthMetric.steps,
        double.infinity,
        HealthRange.today(noon),
      ),
      throwsArgumentError,
    );
  });
}

class _RichHealthStore extends Fake implements Health {
  bool? permissionResult = true;

  @override
  Future<void> configure() async {}

  @override
  bool isDataTypeAvailable(HealthDataType type) => const {
    HealthDataType.STEPS,
    HealthDataType.ACTIVE_ENERGY_BURNED,
    HealthDataType.SLEEP_ASLEEP,
    HealthDataType.WORKOUT,
  }.contains(type);

  @override
  Future<bool?> hasPermissions(
    List<HealthDataType> types, {
    List<HealthDataAccess>? permissions,
  }) async => permissionResult;

  @override
  Future<List<HealthDataPoint>> getHealthDataFromTypes({
    required List<HealthDataType> types,
    required DateTime startTime,
    required DateTime endTime,
    List<RecordingMethod> recordingMethodsToFilter = const [],
    int? limit,
    Map<HealthDataType, HealthDataUnit>? preferredUnits,
  }) async {
    final type = types.single;
    if (type == HealthDataType.STEPS) {
      return [
        _numPoint(
          type,
          1500,
          startTime,
          startTime.add(const Duration(hours: 1)),
        ),
        _numPoint(
          type,
          2000,
          startTime.add(const Duration(hours: 2)),
          startTime.add(const Duration(hours: 3)),
        ),
      ];
    }
    if (type == HealthDataType.ACTIVE_ENERGY_BURNED) {
      return [
        _numPoint(
          type,
          420,
          startTime,
          startTime.add(const Duration(hours: 1)),
        ),
      ];
    }
    if (type == HealthDataType.SLEEP_ASLEEP) {
      return [
        _numPoint(
          type,
          360,
          startTime,
          startTime.add(const Duration(hours: 6)),
        ),
      ];
    }
    if (type == HealthDataType.WORKOUT) {
      return [
        HealthDataPoint(
          uuid: 'w-1',
          value: WorkoutHealthValue(
            workoutActivityType: HealthWorkoutActivityType.RUNNING,
            totalEnergyBurned: 300,
            totalDistance: 5000,
          ),
          type: HealthDataType.WORKOUT,
          unit: HealthDataUnit.NO_UNIT,
          dateFrom: startTime,
          dateTo: startTime.add(const Duration(minutes: 30)),
          sourcePlatform: HealthPlatformType.appleHealth,
          sourceDeviceId: 'watch',
          sourceId: 'watch',
          sourceName: 'Apple Watch',
        ),
      ];
    }
    return const [];
  }

  HealthDataPoint _numPoint(
    HealthDataType type,
    num value,
    DateTime from,
    DateTime to,
  ) => HealthDataPoint(
    uuid: '${type.name}-${from.millisecondsSinceEpoch}',
    value: NumericHealthValue(numericValue: value),
    type: type,
    unit: HealthDataUnit.COUNT,
    dateFrom: from,
    dateTo: to,
    sourcePlatform: HealthPlatformType.appleHealth,
    sourceDeviceId: 'watch',
    sourceId: 'watch',
    sourceName: 'Health',
  );
}
