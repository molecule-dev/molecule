import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class Replay extends NativeMotion {
  Replay()
    : super(
        permission: (request) async =>
            request ? MotionPermission.granted : MotionPermission.prompt,
      );
  final samples = StreamController<SensorReading>.broadcast(sync: true);
  final field = StreamController<SensorReading>.broadcast(sync: true);
  final spin = StreamController<SensorReading>.broadcast(sync: true);
  final linear = StreamController<SensorReading>.broadcast(sync: true);
  @override
  Stream<SensorReading> accelerometer({
    int frequency = 30,
    bool gravity = true,
  }) => (gravity ? samples : linear).stream;
  @override
  Stream<SensorReading> magnetometer({int frequency = 30}) => field.stream;
  @override
  Stream<SensorReading> gyroscope({int frequency = 30}) => spin.stream;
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
}
