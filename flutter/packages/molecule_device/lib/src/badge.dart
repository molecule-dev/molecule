import 'dart:async';

import 'package:app_badge_plus/app_badge_plus.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:permission_handler/permission_handler.dart';

const badgeBond = Bond<BadgeProvider>('badge');

enum BadgePermission { granted, denied, prompt, unsupported }

typedef BadgeState = ({int count, bool supported, bool permissionGranted});
typedef BadgeCapabilities = ({
  bool supported,
  bool requiresPermission,
  int? maxCount,
  bool supportsText,
  bool canClear,
});

abstract interface class BadgeProvider {
  Future<void> set(int count);
  Future<int> get();
  Future<void> clear();
  Future<int> increment([int amount = 1]);
  Future<int> decrement([int amount = 1]);
  Future<bool> isSupported();
  Future<BadgePermission> getPermissionStatus();
  Future<BadgePermission> requestPermission();
  Future<BadgeState> getState();
  Future<BadgeCapabilities> getCapabilities();
}

/// The counter reflects the last successful update during this process.
class NativeBadge implements BadgeProvider {
  NativeBadge({this.permission});
  final Future<BadgePermission> Function(bool request)? permission;
  int _count = 0;
  Future<void> _tail = Future.value();
  Future<int> _change(int Function(int) update) {
    final next = _tail.then((_) async {
      final count = update(_count).clamp(0, 0x7fffffff);
      await AppBadgePlus.updateBadge(count);
      return _count = count;
    });
    _tail = next.then<void>((_) {}, onError: (Object _) {});
    return next;
  }

  @override
  Future<void> set(int count) async {
    await _change((_) => count);
  }

  @override
  Future<int> get() async {
    await _tail;
    return _count;
  }

  @override
  Future<void> clear() => set(0);
  @override
  Future<int> increment([int amount = 1]) => _change((n) => n + amount);
  @override
  Future<int> decrement([int amount = 1]) => _change((n) => n - amount);
  @override
  Future<bool> isSupported() async {
    try {
      return await AppBadgePlus.isSupported();
    } on MissingPluginException {
      return false;
    }
  }

  bool get _requiresPermission =>
      permission != null ||
      !kIsWeb &&
          [
            TargetPlatform.android,
            TargetPlatform.iOS,
          ].contains(defaultTargetPlatform);
  Future<BadgePermission> _status(bool request) async {
    if (!await isSupported()) return BadgePermission.unsupported;
    if (permission != null) return permission!(request);
    if (!_requiresPermission) return BadgePermission.granted;
    final status = await (request
        ? Permission.notification.request()
        : Permission.notification.status);
    if (status.isGranted || status.isProvisional)
      return BadgePermission.granted;
    return status.isDenied && !request
        ? BadgePermission.prompt
        : BadgePermission.denied;
  }

  @override
  Future<BadgePermission> getPermissionStatus() => _status(false);
  @override
  Future<BadgePermission> requestPermission() => _status(true);
  @override
  Future<BadgeState> getState() async {
    final status = await getPermissionStatus();
    return (
      count: await get(),
      supported: status != BadgePermission.unsupported,
      permissionGranted: status == BadgePermission.granted,
    );
  }

  @override
  Future<BadgeCapabilities> getCapabilities() async {
    final supported = await isSupported();
    return (
      supported: supported,
      requiresPermission: _requiresPermission,
      maxCount: 0x7fffffff,
      supportsText: false,
      canClear: supported,
    );
  }
}

extension BadgeOperations on BadgeProvider {
  Future<bool> setWithPermission(int count) async {
    try {
      var status = await getPermissionStatus();
      if (status == BadgePermission.prompt) status = await requestPermission();
      if (status != BadgePermission.granted) return false;
      await set(count);
      return true;
    } catch (_) {
      return false;
    }
  }

  VoidCallback syncBadge(
    FutureOr<int> Function() read, {
    Duration interval = const Duration(seconds: 5),
  }) {
    if (interval <= Duration.zero) throw ArgumentError.value(interval);
    bool running = true;
    Timer? timer;
    Future<void> sync() async {
      try {
        final value = await read();
        if (running) await set(value);
      } catch (_) {
        /* Retry on the next tick. */
      }
      if (running) timer = Timer(interval, sync);
    }

    unawaited(sync());
    return () {
      running = false;
      timer?.cancel();
    };
  }
}
