import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

enum PushPlatform { web, ios, android }

enum PushPermission { granted, denied, prompt, defaultStatus }

enum PushFailure {
  permissionDenied,
  serverUnconfigured,
  registerFailed,
  persistFailed,
}

/// Interactive action button attached to a push or local notification.
class PushNotificationAction {
  const PushNotificationAction({
    required this.id,
    required this.title,
    this.icon,
  });

  final String id;
  final String title;
  final String? icon;

  Map<String, Object?> toJson() => {
    'id': id,
    'title': title,
    if (icon != null) 'icon': icon,
  };
}

/// Normalized push or delivered notification payload.
class PushNotification {
  const PushNotification({
    required this.id,
    required this.title,
    this.body,
    this.data,
    this.badge,
    this.sound,
    this.icon,
    this.image,
    this.clickAction,
    this.tag,
    this.requireInteraction,
    this.timestamp,
    this.actions,
  });

  final String id;
  final String title;
  final String? body;
  final Map<String, Object?>? data;
  final int? badge;
  final String? sound;
  final String? icon;
  final String? image;
  final String? clickAction;
  final String? tag;
  final bool? requireInteraction;
  final int? timestamp;
  final List<PushNotificationAction>? actions;
}

/// Event emitted when a push notification arrives.
class NotificationReceivedEvent {
  const NotificationReceivedEvent({
    required this.notification,
    this.foreground = true,
  });

  final PushNotification notification;
  final bool foreground;
}

/// Event emitted when the user taps a notification or one of its actions.
class NotificationActionEvent {
  const NotificationActionEvent({required this.notification, this.actionId});

  final PushNotification notification;
  final String? actionId;
}

typedef NotificationReceivedListener = void Function(
  NotificationReceivedEvent event,
);
typedef NotificationActionListener = void Function(
  NotificationActionEvent event,
);
typedef TokenChangeListener = void Function(PushToken token);

/// Options for scheduling a local notification.
class LocalNotificationOptions {
  const LocalNotificationOptions({
    this.id,
    required this.title,
    this.body,
    this.at,
    this.repeat,
    this.extra,
    this.sound,
    this.badge,
    this.channelId,
    this.actions,
  });

  final String? id;
  final String title;
  final String? body;
  final DateTime? at;
  final String? repeat;
  final Map<String, Object?>? extra;
  final String? sound;
  final int? badge;
  final String? channelId;
  final List<PushNotificationAction>? actions;
}

class PushToken {
  const PushToken(this.platform, this.value, {this.timestamp});
  final int? timestamp;
  final PushPlatform platform;
  final String value;
  Object? get subscription => switch (platform) {
    PushPlatform.web => jsonDecode(value),
    PushPlatform.ios => {'registrationId': value},
    PushPlatform.android => {
      'registrationId': value,
      'registrationType': 'FCM',
    },
  };
  Map<String, Object?> get patch => {
    'pushSubscription': subscription,
    'hasPushSubscription': true,
    if (platform != PushPlatform.web)
      'pushPlatform': platform == PushPlatform.ios ? 'apn' : 'fcm',
  };
}

abstract interface class PushProvider {
  PushPlatform get platform;
  Future<PushPermission> checkPermission();
  Future<PushPermission> requestPermission();
  Future<PushToken> register({String? vapidPublicKey});
  Future<PushToken?> getToken();
  Future<void> unregister();
}

/// Unified full-surface push provider base with default implementations for
/// event listeners, local notification scheduling, delivered notifications,
/// and badge management.
abstract mixin class PushProviderBase implements PushProvider {
  VoidCallback onNotificationReceived(NotificationReceivedListener listener) =>
      () {};

  VoidCallback onNotificationAction(NotificationActionListener listener) =>
      () {};

  VoidCallback onTokenChange(TokenChangeListener listener) => () {};

  Future<String> scheduleLocal(LocalNotificationOptions options) =>
      Future.error(UnsupportedError('Local notifications unavailable'));

  Future<void> cancelLocal(String id) async {}

  Future<void> cancelAllLocal() async {}

  Future<List<LocalNotificationOptions>> getPendingLocal() async => const [];

  Future<List<PushNotification>> getDelivered() async => const [];

  Future<void> removeDelivered(List<String> ids) async {}

  Future<void> removeAllDelivered() async {}

  Future<void> setBadge(int count) async {}

  Future<int> getBadge() async => 0;

  Future<void> clearBadge() => setBadge(0);

  void destroy() {}
}

const pushBond = Bond<PushProvider>('push');

/// Bonds the active [PushProvider].
void setPushProvider(PushProvider provider) => setProvider(pushBond, provider);

/// Returns the bonded [PushProvider], throwing [StateError] when none is set.
PushProvider getPushProvider() => getProvider(pushBond);

/// Returns whether a [PushProvider] is currently bonded.
bool hasPushProvider() => isBonded(pushBond);

/// Typed result returned by [enablePushNotifications] and
/// [disablePushNotifications], matching `@molecule/app-push` `PushToggleResult`.
class PushToggleResult {
  const PushToggleResult.ok() : ok = true, reason = null, message = null;

  const PushToggleResult.failed(PushFailure this.reason, {this.message})
    : ok = false;

  final bool ok;
  final PushFailure? reason;
  final String? message;
}

/// Picks the caller's own device row: prefers `isCurrent == true`, else first.
Map<String, dynamic>? findCurrentDevice(List<Map<String, dynamic>>? devices) {
  if (devices == null || devices.isEmpty) return null;
  return devices.where((row) => row['isCurrent'] == true).firstOrNull ??
      devices.first;
}

/// Converts a [PushToken] into the device resource's `pushSubscription` value.
Object? subscriptionFromToken(PushToken token) => token.subscription;

/// Maps a [PushToken] platform to the server's `pushPlatform` string.
String pushPlatformFromToken(PushToken token) => switch (token.platform) {
  PushPlatform.android => 'fcm',
  PushPlatform.ios => 'apn',
  PushPlatform.web => 'web',
};

/// Enables push notifications for the signed-in user's current device without
/// throwing — every failure is returned as a typed [PushToggleResult].
Future<PushToggleResult> enablePushNotifications({
  required HttpProvider http,
  PushProvider? provider,
}) async {
  final adapter = provider ?? getPushProvider();
  final permission = await adapter.requestPermission();
  if (permission != PushPermission.granted) {
    return const PushToggleResult.failed(PushFailure.permissionDenied);
  }

  String? vapidKey;
  if (adapter.platform == PushPlatform.web) {
    try {
      final data = (await http.get('devices/push/public-key')).data;
      vapidKey = (data as Map)['publicKey'] as String?;
    } catch (_) {
      vapidKey = null;
    }
    if (vapidKey == null || vapidKey.isEmpty) {
      return const PushToggleResult.failed(PushFailure.serverUnconfigured);
    }
  }

  late final PushToken token;
  try {
    token = await adapter.register(vapidPublicKey: vapidKey);
  } catch (error) {
    return PushToggleResult.failed(
      PushFailure.registerFailed,
      message: error.toString(),
    );
  }

  try {
    final sessions = DeviceSessions(http);
    final current = await sessions.current();
    if (current == null) {
      return const PushToggleResult.failed(PushFailure.persistFailed);
    }
    final id = current['id'] as String;
    if (id.trim().isEmpty || id == '.' || id == '..') {
      return const PushToggleResult.failed(PushFailure.persistFailed);
    }
    await http.patch('devices/${Uri.encodeComponent(id)}', token.patch);
  } catch (error) {
    return PushToggleResult.failed(
      PushFailure.persistFailed,
      message: error.toString(),
    );
  }

  return const PushToggleResult.ok();
}

/// Disables push notifications on the current device: unsubscribes locally
/// (best effort) and clears the server subscription row.
Future<PushToggleResult> disablePushNotifications({
  required HttpProvider http,
  PushProvider? provider,
}) async {
  final adapter = provider ?? getPushProvider();
  try {
    await adapter.unregister();
  } catch (_) {
    // Best-effort local unsubscribe; server clear below stops future sends.
  }

  try {
    final sessions = DeviceSessions(http);
    final current = await sessions.current();
    if (current != null) {
      final id = current['id'] as String;
      await http.patch('devices/${Uri.encodeComponent(id)}', {
        'pushSubscription': null,
        'hasPushSubscription': false,
      });
    }
  } catch (error) {
    return PushToggleResult.failed(
      PushFailure.persistFailed,
      message: error.toString(),
    );
  }

  return const PushToggleResult.ok();
}

/// Reads whether push is enabled on the current device from `GET /devices`.
Future<bool> readCurrentDevicePushEnabled(HttpProvider http) =>
    DeviceSessions(http).pushEnabled();

class DeviceSessions {
  const DeviceSessions(this.http);
  final HttpProvider http;
  Future<List<Map<String, dynamic>>> list() async {
    final data = (await http.get('devices')).data;
    if (data is! List) throw const FormatException('Expected devices');
    return data.cast<Map<String, dynamic>>();
  }

  Future<Map<String, dynamic>?> current() async {
    final rows = await list();
    return findCurrentDevice(rows);
  }

  String _path(String id) {
    if (id.trim().isEmpty || id == '.' || id == '..') {
      throw ArgumentError.value(id);
    }
    return 'devices/${Uri.encodeComponent(id)}';
  }

  Future<void> revoke(String id) async {
    await http.delete(_path(id));
  }

  Future<bool> pushEnabled() async {
    try {
      return (await current())?['hasPushSubscription'] == true;
    } catch (_) {
      return false;
    }
  }

  Future<void> setPush(bool enabled, {PushProvider? provider}) async {
    final adapter = provider ?? getProvider(pushBond);
    PushToken? token;
    if (enabled) {
      if (await adapter.requestPermission() != PushPermission.granted) {
        throw PushFailure.permissionDenied;
      }
      String? key;
      if (adapter.platform == PushPlatform.web) {
        try {
          final data = (await http.get('devices/push/public-key')).data;
          key = (data as Map)['publicKey'] as String?;
        } catch (_) {
          throw PushFailure.serverUnconfigured;
        }
        if (key == null || key.isEmpty) throw PushFailure.serverUnconfigured;
      }
      try {
        token = await adapter.register(vapidPublicKey: key);
      } catch (_) {
        throw PushFailure.registerFailed;
      }
    } else {
      try {
        await adapter.unregister();
      } catch (_) {
        // The API subscription must still be removed after local revocation fails.
      }
    }
    try {
      final row = await current();
      if (row == null) {
        if (enabled) throw PushFailure.persistFailed;
        return;
      }
      await http.patch(
        _path(row['id'] as String),
        token?.patch ??
            {'pushSubscription': null, 'hasPushSubscription': false},
      );
    } catch (_) {
      throw PushFailure.persistFailed;
    }
  }
}
