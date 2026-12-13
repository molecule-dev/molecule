import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:geolocator/geolocator.dart';
import 'package:molecule_device/src/geolocation.dart';

final now = DateTime.utc(2026, 1, 1);
Position fix(int seconds) => Position(
  longitude: 2,
  latitude: 3,
  timestamp: now.subtract(Duration(seconds: seconds)),
  accuracy: 2,
  altitude: 4,
  altitudeAccuracy: 1,
  heading: 80,
  headingAccuracy: 4,
  speed: 5,
  speedAccuracy: 2,
);

class _Geo extends GeolocatorPlatform {
  final stream = StreamController<Position>();
  LocationSettings? settings;
  LocationPermission permission = LocationPermission.whileInUse;
  int reads = 0;
  Future<LocationPermission> checkPermission() async => permission;
  Future<LocationPermission> requestPermission() async => permission;
  Future<Position?> getLastKnownPosition({
    bool forceLocationManager = false,
  }) async {
    reads++;
    return fix(10);
  }

  Future<Position> getCurrentPosition({
    LocationSettings? locationSettings,
  }) async {
    settings = locationSettings;
    if (permission == LocationPermission.deniedForever)
      throw const PermissionDeniedException('denied');
    return fix(0);
  }

  Stream<Position> getPositionStream({LocationSettings? locationSettings}) {
    settings = locationSettings;
    return stream.stream;
  }
}

void main() {
  late _Geo platform;
  late NativeGeolocation geo;
  setUp(() {
    platform = _Geo();
    geo = NativeGeolocation(platform: platform, clock: () => now);
  });
  test('Geolocation honors permission boundaries, fresh fix age and accuracy requests', () async {
    expect(await geo.checkPermission(), GeoPermission.granted);
    expect(
      (await geo.getCurrentPosition(maximumAge: const Duration(seconds: 10)))
          .timestamp,
      fix(10).timestamp,
    );
    expect(platform.settings, isNull);
    final location = await geo.getCurrentPosition(
      maximumAge: const Duration(seconds: 9),
      highAccuracy: true,
    );
    expect(location.timestamp, now);
    expect(location.heading, 80);
    expect(platform.settings!.accuracy, LocationAccuracy.high);
    platform.permission = LocationPermission.denied;
    expect(await geo.checkPermission(), GeoPermission.prompt);
    expect(await geo.requestPermission(), GeoPermission.denied);
    platform.permission = LocationPermission.deniedForever;
    await expectLater(
      geo.getCurrentPosition(maximumAge: const Duration(hours: 1)),
      throwsA(
        isA<GeoException>().having(
          (e) => e.code,
          'code',
          GeoError.permissionDenied,
        ),
      ),
    );
    expect(platform.reads, 2);
  });
  test('Geolocation stream signals timeouts, continues fixes and cancels native subscription', () async {
    final updates = <Object>[];
    final sub = geo
        .watchPosition(distanceFilter: 35, timeout: const Duration(seconds: 5))
        .listen(updates.add, onError: (Object error) => updates.add(error));
    platform.stream
      ..add(fix(1))
      ..addError(TimeoutException('timeout'))
      ..add(fix(0));
    await Future<void>.delayed(Duration.zero);
    expect(platform.settings!.distanceFilter, 35);
    expect(platform.settings!.timeLimit, const Duration(seconds: 5));
    expect(updates.length, 3);
    expect((updates[1] as GeoException).code, GeoError.timeout);
    expect((updates.last as Position).timestamp, now);
    await sub.cancel();
    expect(platform.stream.hasListener, isFalse);
    await platform.stream.close();
  });
  test('Geolocation distance uses the shorter route across the dateline and remains finite at antipodes', () {
    const from = (latitude: 0.0, longitude: 179.0);
    expect(geo.calculateDistance(from, from), 0);
    expect(
      geo.calculateDistance(from, (latitude: 0, longitude: -179)),
      closeTo(222390, 1),
    );
    expect(
      geo.calculateDistance(from, (latitude: 0, longitude: -1)),
      closeTo(20015087, 1),
    );
  });
}
