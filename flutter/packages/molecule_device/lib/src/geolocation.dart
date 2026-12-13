import 'dart:async';
import 'dart:math' as math;

import 'package:geolocator/geolocator.dart';
import 'package:molecule_core/molecule_core.dart';
export 'package:geolocator/geolocator.dart' show Position;

typedef GeoPoint = ({double latitude, double longitude});
double toRadians(double degrees) => degrees * math.pi / 180;
double haversineDistance(GeoPoint from, GeoPoint to) {
  final lat = math.sin(toRadians(to.latitude - from.latitude) / 2);
  final lon = math.sin(toRadians(to.longitude - from.longitude) / 2);
  final a =
      (lat * lat +
              math.cos(toRadians(from.latitude)) *
                  math.cos(toRadians(to.latitude)) *
                  lon *
                  lon)
          .clamp(0, 1);
  return 12742000 * math.atan2(math.sqrt(a), math.sqrt(1 - a));
}

enum GeoPermission { granted, denied, prompt }

enum GeoError { permissionDenied, positionUnavailable, timeout, unknown }

class GeoException implements Exception {
  GeoException(this.cause)
    : code = switch (cause) {
        PermissionDeniedException() => GeoError.permissionDenied,
        LocationServiceDisabledException() ||
        PositionUpdateException() => GeoError.positionUnavailable,
        TimeoutException() => GeoError.timeout,
        _ => GeoError.unknown,
      };
  final Object cause;
  final GeoError code;
  @override
  String toString() => code.name;
}

abstract interface class GeolocationProvider {
  Future<GeoPermission> checkPermission();
  Future<GeoPermission> requestPermission();
  Future<Position> getCurrentPosition({
    bool highAccuracy,
    Duration maximumAge,
    Duration? timeout,
  });
  Stream<Position> watchPosition({
    bool highAccuracy,
    int distanceFilter,
    Duration? timeout,
    Duration maximumAge,
  });
  double calculateDistance(GeoPoint from, GeoPoint to);
}

const geolocationBond = Bond<GeolocationProvider>('geolocation');

class NativeGeolocation implements GeolocationProvider {
  NativeGeolocation({GeolocatorPlatform? platform, DateTime Function()? clock})
    : _platform = platform ?? GeolocatorPlatform.instance,
      _clock = clock ?? DateTime.now;
  final GeolocatorPlatform _platform;
  final DateTime Function() _clock;
  GeoPermission _permission(LocationPermission value) => switch (value) {
    LocationPermission.always ||
    LocationPermission.whileInUse => GeoPermission.granted,
    LocationPermission.deniedForever => GeoPermission.denied,
    _ => GeoPermission.prompt,
  };
  Future<GeoPermission> checkPermission() async =>
      _permission(await _platform.checkPermission());
  Future<GeoPermission> requestPermission() async {
    final choice = await _platform.requestPermission();
    return choice == LocationPermission.denied
        ? GeoPermission.denied
        : _permission(choice);
  }

  double calculateDistance(GeoPoint from, GeoPoint to) =>
      haversineDistance(from, to);
  Future<Position?> _cached(Duration maxAge) async {
    if (maxAge <= Duration.zero ||
        await checkPermission() != GeoPermission.granted)
      return null;
    try {
      final cached = await _platform.getLastKnownPosition();
      if (cached == null) return null;
      final age = _clock().difference(cached.timestamp);
      return age >= Duration.zero && age <= maxAge ? cached : null;
    } on UnsupportedError {
      return null;
    }
  }

  LocationSettings _settings(bool high, int distance, Duration? timeout) =>
      LocationSettings(
        accuracy: high ? LocationAccuracy.high : LocationAccuracy.medium,
        distanceFilter: distance,
        timeLimit: timeout,
      );
  Future<Position> getCurrentPosition({
    bool highAccuracy = false,
    Duration maximumAge = Duration.zero,
    Duration? timeout,
  }) async {
    Future<Position> query() async =>
        await _cached(maximumAge) ??
        await _platform.getCurrentPosition(
          locationSettings: _settings(highAccuracy, 0, timeout),
        );
    try {
      return await (timeout == null ? query() : query().timeout(timeout));
    } catch (e) {
      throw GeoException(e);
    }
  }

  Stream<Position> watchPosition({
    bool highAccuracy = false,
    int distanceFilter = 0,
    Duration? timeout,
    Duration maximumAge = Duration.zero,
  }) async* {
    if (distanceFilter < 0) throw RangeError.value(distanceFilter);
    try {
      final cached = await _cached(maximumAge);
      if (cached != null) yield cached;
      yield* _platform
          .getPositionStream(
            locationSettings: _settings(highAccuracy, distanceFilter, timeout),
          )
          .handleError((Object error) {
            throw GeoException(error);
          });
    } catch (e) {
      if (e is GeoException) rethrow;
      throw GeoException(e);
    }
  }
}
