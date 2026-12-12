import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class Replay extends NativeMotion {
  Replay({
    super.probeTimeout = const Duration(milliseconds: 25),
    super.permission = _defaultPermission,
  });
  static Future<MotionPermission> _defaultPermission(bool request) async =>
      request ? MotionPermission.granted : MotionPermission.prompt;
  final samples = StreamController<SensorReading>.broadcast(sync: true);
  final field = StreamController<SensorReading>.broadcast(sync: true);
  final spin = StreamController<SensorReading>.broadcast(sync: true);
  final linear = StreamController<SensorReading>.broadcast(sync: true);
  final requestedFrequencies = <String, int>{};
  bool throwOnGyro = false;
  bool emitMagError = false;
  @override
  Stream<SensorReading> accelerometer({
    int frequency = 60,
    bool gravity = true,
  }) {
    requestedFrequencies[gravity ? 'accel' : 'linear'] = frequency;
    return (gravity ? samples : linear).stream;
  }

  @override
  Stream<SensorReading> magnetometer({int frequency = 60}) {
    requestedFrequencies['mag'] = frequency;
    return emitMagError ? Stream.error(StateError('no mag')) : field.stream;
  }

  @override
  Stream<SensorReading> gyroscope({int frequency = 60}) {
    requestedFrequencies['gyro'] = frequency;
    if (throwOnGyro) throw UnsupportedError('no gyro');
    return spin.stream;
  }

  Future<void> close() async {
    for (final feed in [samples, field, spin, linear]) {
      await feed.close();
    }
  }
}

void main() {
  final date = DateTime.utc(2025);
  late Replay source;
  setUp(() {
    source = Replay();
    bond(motionBond, source);
  });
  tearDown(() async {
    reset();
    await source.close();
  });
  test('motion normalizes and projects vectors with a defined zero and missing compass', () {
    const a = Vector3D(3, 4, 0), b = Vector3D(0, 0, 1);
    expect(a.magnitude, 5);
    expect(a.normalized.x, .6);
    expect(a.dot(b), 0);
    expect(a.cross(b).x, 4);
    expect(const Vector3D(0, 0, 0).normalized.magnitude, 0);
    final tilted = SensorReading(0, 1, 1, date);
    expect(tilted.tilt.pitch, 45);
    expect(calculateOrientation(tilted, null).absolute, isFalse);
    expect(() => sensorPeriod(0), throwsRangeError);
  });
  test('motion frames combine available sensors at the requested rate and cancel all streams', () async {
    final provider = getProvider(motionBond);
    final result = provider.motion(frequency: 50).first;
    source.field.add(SensorReading(0, 1, 0, date));
    source.spin.add(SensorReading(2, 0, 0, date));
    source.linear.add(SensorReading(3, 0, 0, date));
    source.samples.add(SensorReading(0, 0, 9.81, date, includesGravity: true));
    final frame = await result;
    expect(frame.orientation.absolute, isTrue);
    expect(frame.orientation.alpha, 0);
    expect(frame.rotationRate!.x, 2);
    expect(frame.acceleration!.x, 3);
    expect(frame.accelerationIncludingGravity.includesGravity, isTrue);
    expect(frame.interval, const Duration(milliseconds: 20));
    for (final feed in [
      source.samples,
      source.field,
      source.spin,
      source.linear,
    ]) {
      expect(feed.hasListener, isFalse);
    }
    expect(await provider.getPermissionStatus(), MotionPermission.prompt);
    expect(await provider.requestPermission(), MotionPermission.granted);
  });
  test(
    'motion shake detector expires old deltas, emits once and unsubscribes',
    () async {
      final shake = source.shakes().first;
      await Future<void>.delayed(Duration.zero);
      for (final (ms, x) in [
        (0, 20.0),
        (1600, 0.0),
        (1700, 20.0),
        (1800, 0.0),
      ]) {
        source.samples.add(
          SensorReading(x, 0, 0, date.add(Duration(milliseconds: ms))),
        );
      }
      expect(await shake, date.add(const Duration(milliseconds: 1800)));
      expect(source.samples.hasListener, isFalse);
    },
  );
  test('motion step counter starts once, resets the peak and stops consuming samples', () async {
    final counts = <int>[];
    final counter = MotionStepCounter(source, counts.add)
      ..start()
      ..start();
    void walk() {
      for (final x in [9.5, 12.0, 9.5, 11.0, 12.0]) {
        source.samples.add(SensorReading(x, 0, 0, date));
      }
    }

    walk();
    expect(counts, [1, 2]);
    counter.reset();
    expect(counter.count, 0);
    walk();
    expect(counts, [1, 2, 1, 2]);
    await counter.stop();
    walk();
    expect(counter.count, 2);
  });

  test('motion supports getCapabilities with probeTimeout, 60Hz/30Hz defaults, one-shot getters, pause/resume, controllers, and edge cases', () async {
    // getCapabilities with fast probeTimeout: only accelerometer emits
    final capFuture = source.getCapabilities();
    source.samples.add(SensorReading(0, 0, 9.81, date, includesGravity: true));
    final caps = await capFuture;
    expect(caps.supported, isTrue);
    expect(caps.hasAccelerometer, isTrue);
    expect(caps.hasGyroscope, isFalse);
    expect(caps.hasMagnetometer, isFalse);
    expect(caps.hasOrientation, isTrue);
    expect(caps.requiresPermission, isTrue);

    // One-shot getters & default 60Hz frequency
    final accelFuture = source.getAccelerometer();
    expect(source.requestedFrequencies['accel'], 60);
    source.samples.add(SensorReading(1, 2, 3, date));
    expect((await accelFuture).x, 1);

    final gyroFuture = source.getGyroscope();
    expect(source.requestedFrequencies['gyro'], 60);
    source.spin.add(SensorReading(0.1, 0.2, 0.3, date));
    expect((await gyroFuture).y, 0.2);

    final orientFuture = source.getOrientation();
    source.samples.add(SensorReading(0, 0, 9.81, date));
    expect((await orientFuture).absolute, isFalse);

    // Antiparallel magnetic field yields zero cross product -> absolute: false
    final antiparallel = calculateOrientation(
      SensorReading(0, 0, 9.81, date),
      const Vector3D(0, 0, -50),
    );
    expect(antiparallel.absolute, isFalse);
    expect(antiparallel.alpha, 0.0);

    // Motion stream resilience when optional sensors throw/error + pause/resume
    source.throwOnGyro = true;
    source.emitMagError = true;
    final received = <MotionFrame>[];
    final sub = source.motion().listen(received.add);
    source.samples.add(SensorReading(0, 0, 9.81, date, includesGravity: true));
    await Future<void>.delayed(Duration.zero);
    expect(received, hasLength(1));
    expect(received.single.rotationRate, isNull);
    sub.pause();
    sub.resume();
    await sub.cancel();
    source.throwOnGyro = false;
    source.emitMagError = false;

    // MotionShakeDetector controller (30Hz) & validation
    var shakes = 0;
    final shakeCtrl = MotionShakeDetector(
      source,
      () => shakes++,
      threshold: 10,
      minShakes: 2,
      window: const Duration(seconds: 2),
    );
    expect(shakeCtrl.isRunning, isFalse);
    shakeCtrl.start();
    expect(shakeCtrl.isRunning, isTrue);
    await Future<void>.delayed(Duration.zero);
    expect(source.requestedFrequencies['accel'], 30);
    source.samples.add(SensorReading(20, 0, 0, date));
    source.samples.add(
      SensorReading(0, 0, 0, date.add(const Duration(milliseconds: 100))),
    );
    await Future<void>.delayed(Duration.zero);
    expect(shakes, 1);
    await shakeCtrl.stop();
    expect(shakeCtrl.isRunning, isFalse);

    expect(
      () => MotionShakeDetector(source, () {}, threshold: -1),
      throwsArgumentError,
    );
    expect(
      () => MotionShakeDetector(source, () {}, minShakes: 0),
      throwsArgumentError,
    );
    expect(
      () => MotionShakeDetector(source, () {}, window: Duration.zero),
      throwsArgumentError,
    );
    await expectLater(source.shakes(threshold: -1).first, throwsArgumentError);

    // MotionTiltDetector controller
    final tilts = <({double pitch, double roll})>[];
    final tiltCtrl = MotionTiltDetector(source, tilts.add, frequency: 45);
    tiltCtrl.start();
    expect(source.requestedFrequencies['accel'], 45);
    source.samples.add(SensorReading(1, 1, 1, date));
    await Future<void>.delayed(Duration.zero);
    expect(tilts.single.pitch, closeTo(45, 1e-6));
    expect(tilts.single.roll, closeTo(45, 1e-6));
    await tiltCtrl.stop();
    expect(tiltCtrl.isRunning, isFalse);

    // Unbonded default permission fallback without permission callback
    final fallbackMotion = Replay(
      probeTimeout: const Duration(milliseconds: 15),
      permission: null,
    );
    addTearDown(fallbackMotion.close);
    expect(
      await fallbackMotion.getPermissionStatus(),
      MotionPermission.unsupported,
    );
  });
}
