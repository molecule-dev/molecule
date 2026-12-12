import 'dart:convert';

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

const pushBond = Bond<PushProvider>('push');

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
    return rows.where((row) => row['isCurrent'] == true).firstOrNull ??
        rows.firstOrNull;
  }

  String _path(String id) {
    if (id.trim().isEmpty || id == '.' || id == '..')
      throw ArgumentError.value(id);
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
      if (await adapter.requestPermission() != PushPermission.granted)
        throw PushFailure.permissionDenied;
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
