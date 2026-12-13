import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:sensors_plus/sensors_plus.dart';

const motionBond = Bond<MotionProvider>('motion');

class Vector3D {
  const Vector3D(this.x, this.y, this.z);
  final double x, y, z;
  double get magnitude => math.sqrt(dot(this));
  Vector3D get normalized {
    final m = magnitude;
    return m == 0 ? this : Vector3D(x / m, y / m, z / m);
  }

  double dot(Vector3D b) => x * b.x + y * b.y + z * b.z;
  Vector3D cross(Vector3D b) =>
      Vector3D(y * b.z - z * b.y, z * b.x - x * b.z, x * b.y - y * b.x);
  ({double pitch, double roll}) get tilt => (
    pitch: math.atan2(y, z) * 180 / math.pi,
    roll: math.atan2(x, z) * 180 / math.pi,
  );
}

class SensorReading extends Vector3D {
  const SensorReading(
    super.x,
    super.y,
    super.z,
    this.timestamp, {
    this.includesGravity = false,
  });
  final DateTime timestamp;
  final bool includesGravity;
}

typedef OrientationReading = ({
  double alpha,
  double beta,
  double gamma,
  DateTime timestamp,
  bool absolute,
});
typedef MotionFrame = ({
  SensorReading accelerationIncludingGravity,
  SensorReading? acceleration,
  SensorReading? rotationRate,
  OrientationReading orientation,
  Duration interval,
  DateTime timestamp,
});
typedef MotionCapabilities = ({
  bool supported,
  bool hasAccelerometer,
  bool hasGyroscope,
  bool hasMagnetometer,
  bool hasOrientation,
  bool requiresPermission,
});

enum MotionPermission { granted, denied, prompt, unsupported }

abstract interface class MotionProvider {
  Stream<SensorReading> accelerometer({
    int frequency = 60,
    bool gravity = true,
  });
  Stream<SensorReading> gyroscope({int frequency = 60});
  Stream<SensorReading> magnetometer({int frequency = 60});
  Stream<OrientationReading> orientation({int frequency = 60});
  Stream<MotionFrame> motion({int frequency = 60});
  Future<MotionCapabilities> getCapabilities();
  Future<MotionPermission> getPermissionStatus();
  Future<MotionPermission> requestPermission();
}

Duration sensorPeriod(int frequency) {
  if (frequency <= 0 || frequency > 1000000)
    throw RangeError.range(frequency, 1, 1000000);
  return Duration(microseconds: (1000000 / frequency).round());
}

OrientationReading calculateOrientation(
  SensorReading gravity,
  Vector3D? magnetic,
) {
  final up = gravity.normalized;
  final east = magnetic?.cross(up).normalized;
  final north = east == null ? null : up.cross(east);
  final absolute = east != null && east.magnitude > 0;
  return (
    alpha: absolute ? math.atan2(east.y, north!.y) * 180 / math.pi % 360 : 0.0,
    beta: gravity.tilt.pitch,
    gamma: gravity.tilt.roll,
    timestamp: gravity.timestamp,
    absolute: absolute,
  );
}

class NativeMotion implements MotionProvider {
  NativeMotion({
    this.permission,
    this.probeTimeout = const Duration(seconds: 2),
  });
  final Future<MotionPermission> Function(bool request)? permission;
  final Duration probeTimeout;
  @override
  Stream<SensorReading> accelerometer({
    int frequency = 60,
    bool gravity = true,
  }) {
    final period = sensorPeriod(frequency);
    if (gravity)
      return accelerometerEventStream(samplingPeriod: period).map(
        (e) => SensorReading(e.x, e.y, e.z, e.timestamp, includesGravity: true),
      );
    return userAccelerometerEventStream(samplingPeriod: period)
        .map((e) => SensorReading(e.x, e.y, e.z, e.timestamp));
  }

  @override
  Stream<SensorReading> gyroscope({int frequency = 60}) =>
      gyroscopeEventStream(samplingPeriod: sensorPeriod(frequency))
          .map((e) => SensorReading(e.x, e.y, e.z, e.timestamp));
  @override
  Stream<SensorReading> magnetometer({int frequency = 60}) =>
      magnetometerEventStream(samplingPeriod: sensorPeriod(frequency))
          .map((e) => SensorReading(e.x, e.y, e.z, e.timestamp));
  @override
  Stream<OrientationReading> orientation({int frequency = 60}) =>
      motion(frequency: frequency).map((e) => e.orientation);

  @override
  Stream<MotionFrame> motion({int frequency = 60}) {
    final interval = sensorPeriod(frequency);
    late final StreamController<MotionFrame> frames;
    SensorReading? user, rotation, field;
    final subscriptions = <StreamSubscription<SensorReading>>[];
    void optional(
      Stream<SensorReading> Function() stream,
      ValueChanged<SensorReading> next,
    ) {
      try {
        subscriptions.add(stream().listen(next, onError: (Object _) {}));
      } catch (_) {
        /* Optional sensors may be absent. */
      }
    }

    frames = StreamController(
      onListen: () {
        optional(
          () => accelerometer(frequency: frequency, gravity: false),
          (e) => user = e,
        );
        optional(() => gyroscope(frequency: frequency), (e) => rotation = e);
        optional(() => magnetometer(frequency: frequency), (e) => field = e);
        subscriptions.add(
          accelerometer(frequency: frequency).listen(
            (g) {
              frames.add((
                accelerationIncludingGravity: g,
                acceleration: user,
                rotationRate: rotation,
                orientation: calculateOrientation(g, field),
                interval: interval,
                timestamp: g.timestamp,
              ));
            },
            onError: frames.addError,
            onDone: frames.close,
          ),
        );
      },
      onPause: () {
        for (final s in subscriptions) {
          s.pause();
        }
      },
      onResume: () {
        for (final s in subscriptions) {
          s.resume();
        }
      },
      onCancel: () async {
        for (final s in subscriptions) {
          await s.cancel();
        }
      },
    );
    return frames.stream;
  }

  @override
  Future<MotionCapabilities> getCapabilities() async {
    Future<bool> available(Stream<SensorReading> Function() read) async {
      try {
        await read().timeout(probeTimeout).first;
        return true;
      } catch (_) {
        return false;
      }
    }

    final results = await Future.wait([
      available(accelerometer),
      available(gyroscope),
      available(magnetometer),
    ]);
    return (
      supported: results.contains(true),
      hasAccelerometer: results[0],
      hasGyroscope: results[1],
      hasMagnetometer: results[2],
      hasOrientation: results[0],
      requiresPermission: permission != null || kIsWeb,
    );
  }

  Future<MotionPermission> _status(bool request) async {
    if (permission != null) return permission!(request);
    if ((await getCapabilities()).supported) return MotionPermission.granted;
    return MotionPermission.unsupported;
  }

  @override
  Future<MotionPermission> getPermissionStatus() => _status(false);
  @override
  Future<MotionPermission> requestPermission() => _status(true);
}

extension MotionDetectors on MotionProvider {
  Future<SensorReading> getAccelerometer() => accelerometer().first;
  Future<SensorReading> getGyroscope() => gyroscope().first;
  Future<OrientationReading> getOrientation() => orientation().first;
  Stream<({double pitch, double roll})> tilts({int frequency = 60}) =>
      accelerometer(frequency: frequency).map((v) => v.tilt);
  Stream<DateTime> shakes({
    double threshold = 15,
    int minShakes = 3,
    Duration window = const Duration(seconds: 1),
  }) {
    if (threshold < 0 || minShakes < 1 || window <= Duration.zero) {
      return Stream.error(ArgumentError('Invalid shake settings'));
    }
    late final StreamController<DateTime> controller;
    StreamSubscription<SensorReading>? sub;
    controller = StreamController<DateTime>(
      onListen: () {
        double last = 0;
        final events = <DateTime>[];
        sub = accelerometer(frequency: 30).listen(
          (value) {
            final magnitude = value.magnitude;
            final delta = (magnitude - last).abs();
            last = magnitude;
            if (delta <= threshold) return;
            events.removeWhere((e) => value.timestamp.difference(e) >= window);
            events.add(value.timestamp);
            if (events.length >= minShakes) {
              events.clear();
              controller.add(value.timestamp);
            }
          },
          onError: controller.addError,
          onDone: controller.close,
        );
      },
      onPause: () => sub?.pause(),
      onResume: () => sub?.resume(),
      onCancel: () => sub?.cancel(),
    );
    return controller.stream;
  }
}

/// Start/stop controller wrapping [MotionDetectors.shakes].
class MotionShakeDetector {
  MotionShakeDetector(
    this.source,
    this.onShake, {
    this.threshold = 15,
    this.minShakes = 3,
    this.window = const Duration(seconds: 1),
  }) {
    if (threshold < 0 || minShakes < 1 || window <= Duration.zero) {
      throw ArgumentError('Invalid shake settings');
    }
  }

  final MotionProvider source;
  final VoidCallback onShake;
  final double threshold;
  final int minShakes;
  final Duration window;
  StreamSubscription<DateTime>? _subscription;

  bool get isRunning => _subscription != null;

  void start() {
    _subscription ??= source
        .shakes(threshold: threshold, minShakes: minShakes, window: window)
        .listen((_) => onShake());
  }

  Future<void> stop() async {
    final old = _subscription;
    _subscription = null;
    await old?.cancel();
  }
}

/// Start/stop controller wrapping [MotionDetectors.tilts].
class MotionTiltDetector {
  MotionTiltDetector(this.source, this.onChange, {this.frequency = 60});

  final MotionProvider source;
  final ValueChanged<({double pitch, double roll})> onChange;
  final int frequency;
  StreamSubscription<({double pitch, double roll})>? _subscription;

  bool get isRunning => _subscription != null;

  void start() {
    _subscription ??= source.tilts(frequency: frequency).listen(onChange);
  }

  Future<void> stop() async {
    final old = _subscription;
    _subscription = null;
    await old?.cancel();
  }
}

class MotionStepCounter {
  MotionStepCounter(this.source, this.onStep);
  final MotionProvider source;
  final ValueChanged<int> onStep;
  StreamSubscription<SensorReading>? _subscription;
  int _count = 0;
  int get count => _count;
  double _peak = 0, _valley = 0;
  void start() {
    _subscription ??= source.accelerometer(frequency: 30).listen((sample) {
      final mag = sample.magnitude;
      if (mag > _peak && mag > 11.2) {
        if (_peak - _valley > 1.2) onStep(++_count);
        _valley = mag;
      }
      if (mag < _valley) _valley = mag;
      _peak = mag;
    });
  }

  Future<void> stop() async {
    final old = _subscription;
    _subscription = null;
    await old?.cancel();
  }

  void reset() {
    _count = 0;
    _peak = 0;
    _valley = 0;
  }
}
