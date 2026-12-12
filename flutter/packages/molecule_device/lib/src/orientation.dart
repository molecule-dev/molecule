import 'dart:async';
import 'dart:ui' show FlutterView;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:molecule_core/molecule_core.dart';

enum OrientationType {
  portrait,
  landscape,
  portraitPrimary,
  landscapePrimary,
  portraitSecondary,
  landscapeSecondary;

  bool get isPortrait => name.startsWith('portrait');
  bool get isLandscape => !isPortrait;
}

enum OrientationLock {
  any,
  natural,
  portrait,
  landscape,
  portraitPrimary,
  landscapePrimary,
  portraitSecondary,
  landscapeSecondary,
}

OrientationType orientationFromAngle(int angle, {bool naturalPortrait = true}) {
  final first = naturalPortrait
      ? OrientationType.portraitPrimary
      : OrientationType.landscapePrimary;
  return switch (angle % 360) {
    90 =>
      naturalPortrait
          ? OrientationType.landscapePrimary
          : OrientationType.portraitPrimary,
    180 =>
      naturalPortrait
          ? OrientationType.portraitSecondary
          : OrientationType.landscapeSecondary,
    270 =>
      naturalPortrait
          ? OrientationType.landscapeSecondary
          : OrientationType.portraitSecondary,
    _ => first,
  };
}

int angleFromOrientation(OrientationType type, {bool naturalPortrait = true}) =>
    (type.isPortrait == naturalPortrait ? 0 : 90) +
    (type.name.endsWith('Secondary') ? 180 : 0);
bool orientationMatchesLock(OrientationType current, OrientationLock lock) =>
    switch (lock) {
      OrientationLock.any || OrientationLock.natural => true,
      OrientationLock.portrait => current.isPortrait,
      OrientationLock.landscape => current.isLandscape,
      _ => current.name == lock.name,
    };

typedef OrientationState = ({
  OrientationType type,
  int angle,
  OrientationLock? lockType,
  bool isLocked,
});
typedef OrientationChange = ({
  OrientationType previous,
  OrientationType current,
  int previousAngle,
  int currentAngle,
});
typedef ScreenDimensions = ({
  double width,
  double height,
  double pixelRatio,
  bool isLandscape,
  bool isPortrait,
});
typedef OrientationCapabilities = ({
  bool supported,
  bool canLock,
  List<OrientationLock> supportedLockTypes,
  bool canDetectChanges,
});

const orientationBond = Bond<ScreenOrientationProvider>('screen-orientation');

abstract interface class ScreenOrientationProvider {
  Future<OrientationType> getOrientation();
  Future<OrientationState> getState();
  Future<ScreenDimensions> getDimensions();
  Future<void> lock(OrientationLock type);
  Future<void> unlock();
  Future<bool> isLocked();
  VoidCallback onChange(ValueChanged<OrientationChange> callback);
  Future<OrientationCapabilities> getCapabilities();
}

extension OrientationActions on ScreenOrientationProvider {
  Future<void> lockPortrait() => lock(OrientationLock.portrait);
  Future<void> lockLandscape() => lock(OrientationLock.landscape);
  Future<void> lockCurrent() async =>
      lock(OrientationLock.values.byName((await getOrientation()).name));
  Future<T> withOrientation<T>(
    OrientationLock type,
    FutureOr<T> Function() action,
  ) async {
    final previous = await getState();
    try {
      await lock(type);
      return await action();
    } finally {
      if (previous.isLocked && previous.lockType != null) {
        await lock(previous.lockType!);
      } else {
        await unlock();
      }
    }
  }
}

/// The view reports layout direction. A sensor adapter may supply precise rotation.
/// Android large screens and iPad multitasking can ignore orientation requests.
class ViewOrientation
    with WidgetsBindingObserver
    implements ScreenOrientationProvider {
  ViewOrientation(
    this.view, {
    this.naturalPortrait = true,
    this.rotation,
    bool? allowLock,
    Future<void> Function(List<DeviceOrientation>)? request,
  }) : _request = request ?? SystemChrome.setPreferredOrientations,
       canLock =
           allowLock ??
           (!kIsWeb &&
               {
                 TargetPlatform.android,
                 TargetPlatform.iOS,
               }.contains(defaultTargetPlatform));
  final FlutterView view;
  final bool naturalPortrait, canLock;
  final int Function()? rotation;
  final Future<void> Function(List<DeviceOrientation>) _request;
  final _listeners = <Object, ValueChanged<OrientationChange>>{};
  OrientationLock? _lock;
  OrientationType? _last;
  OrientationType get _type => rotation == null
      ? (view.physicalSize.width > view.physicalSize.height
            ? OrientationType.landscape
            : OrientationType.portrait)
      : orientationFromAngle(rotation!(), naturalPortrait: naturalPortrait);
  int _angle(OrientationType type) =>
      angleFromOrientation(type, naturalPortrait: naturalPortrait);
  @override
  Future<OrientationType> getOrientation() async => _type;
  @override
  Future<OrientationState> getState() async {
    final type = _type;
    return (
      type: type,
      angle: _angle(type),
      lockType: _lock,
      isLocked: _lock != null,
    );
  }

  @override
  Future<ScreenDimensions> getDimensions() async {
    final size = view.physicalSize / view.devicePixelRatio;
    return (
      width: size.width,
      height: size.height,
      pixelRatio: view.devicePixelRatio,
      isLandscape: size.width > size.height,
      isPortrait: size.width <= size.height,
    );
  }

  @override
  Future<void> lock(OrientationLock type) async {
    if (!canLock) throw UnsupportedError('Orientation locking unavailable');
    await _request(switch (type) {
      OrientationLock.any => [],
      OrientationLock.natural => [
        naturalPortrait
            ? DeviceOrientation.portraitUp
            : DeviceOrientation.landscapeLeft,
      ],
      OrientationLock.portrait => [
        DeviceOrientation.portraitUp,
        DeviceOrientation.portraitDown,
      ],
      OrientationLock.landscape => [
        DeviceOrientation.landscapeLeft,
        DeviceOrientation.landscapeRight,
      ],
      OrientationLock.portraitPrimary => [DeviceOrientation.portraitUp],
      OrientationLock.portraitSecondary => [DeviceOrientation.portraitDown],
      OrientationLock.landscapePrimary => [DeviceOrientation.landscapeLeft],
      OrientationLock.landscapeSecondary => [DeviceOrientation.landscapeRight],
    });
    _lock = type == OrientationLock.any ? null : type;
  }

  @override
  Future<void> unlock() async {
    if (_lock != null) await lock(OrientationLock.any);
  }

  @override
  Future<bool> isLocked() async => _lock != null;
  @override
  VoidCallback onChange(ValueChanged<OrientationChange> callback) {
    if (_listeners.isEmpty) {
      _last = _type;
      WidgetsBinding.instance.addObserver(this);
    }
    final id = Object();
    _listeners[id] = callback;
    return () {
      if (_listeners.remove(id) != null && _listeners.isEmpty)
        WidgetsBinding.instance.removeObserver(this);
    };
  }

  @override
  void didChangeMetrics() {
    final current = _type, previous = _last;
    _last = current;
    if (previous == null || previous == current) return;
    for (final callback in _listeners.values.toList()) {
      callback((
        current: current,
        previous: previous,
        currentAngle: _angle(current),
        previousAngle: _angle(previous),
      ));
    }
  }

  @override
  Future<OrientationCapabilities> getCapabilities() async => (
    supported: true,
    canLock: canLock,
    supportedLockTypes: canLock
        ? OrientationLock.values
        : const <OrientationLock>[],
    canDetectChanges: true,
  );
}
