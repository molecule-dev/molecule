import 'dart:async';
import 'dart:math' show max;

import 'package:flutter/foundation.dart';

import 'push.dart';

/// Android notification channel importance matching `expo-notifications`
/// `AndroidImportance`.
enum AndroidChannelImportance {
  unknown,
  unspecified,
  none,
  min,
  low,
  defaultLevel,
  high,
  max,
}

/// Android notification channel configuration passed to
/// `setNotificationChannelAsync`.
class AndroidNotificationChannelConfig {
  const AndroidNotificationChannelConfig({
    required this.id,
    required this.name,
    this.description,
    this.importance = AndroidChannelImportance.defaultLevel,
  });

  final String id;
  final String name;
  final String? description;
  final AndroidChannelImportance importance;
}

/// Foreground presentation policy matching `expo-notifications`
/// `setNotificationHandler`.
class ForegroundPresentationOptions {
  const ForegroundPresentationOptions({
    this.shouldShowAlert = true,
    this.shouldPlaySound = true,
    this.shouldSetBadge = true,
    this.shouldShowBanner = true,
    this.shouldShowList = true,
  });

  final bool shouldShowAlert;
  final bool shouldPlaySound;
  final bool shouldSetBadge;
  final bool shouldShowBanner;
  final bool shouldShowList;
}

/// Raw notification request passed to [ExpoNotificationsBridge.scheduleNotificationAsync].
class ExpoScheduledNotificationRequest {
  const ExpoScheduledNotificationRequest({
    required this.identifier,
    required this.title,
    this.body,
    this.data,
    this.sound,
    this.badge,
    this.triggerDate,
    this.channelId,
  });

  final String identifier;
  final String title;
  final String? body;
  final Map<String, Object?>? data;
  final String? sound;
  final int? badge;
  final DateTime? triggerDate;
  final String? channelId;
}

/// Injectable Expo / React Native notifications bridge matching
/// `expo-notifications`.
abstract interface class ExpoNotificationsBridge {
  Future<String> getPermissionsAsync();
  Future<String> requestPermissionsAsync();
  Future<String> getExpoPushTokenAsync({String? projectId});
  Future<void> unregisterForNotificationsAsync();
  Future<void> setNotificationChannelAsync(
    AndroidNotificationChannelConfig channel,
  );
  void setNotificationHandler(ForegroundPresentationOptions options);
  VoidCallback addNotificationReceivedListener(
    void Function(PushNotification notification) listener,
  );
  VoidCallback addNotificationResponseReceivedListener(
    void Function(PushNotification notification, String actionId) listener,
  );
  VoidCallback addPushTokenListener(void Function(String nativeToken) listener);
  Future<String> scheduleNotificationAsync({
    String? id,
    required String title,
    String? body,
    Map<String, Object?>? data,
    String? sound,
    int? badge,
    DateTime? triggerDate,
    String? channelId,
  });
  Future<void> cancelScheduledNotificationAsync(String id);
  Future<void> cancelAllScheduledNotificationsAsync();
  Future<List<ExpoScheduledNotificationRequest>>
  getAllScheduledNotificationsAsync();
  Future<List<PushNotification>> getPresentedNotificationsAsync();
  Future<void> dismissNotificationAsync(String id);
  Future<void> dismissAllNotificationsAsync();
  Future<void> setBadgeCountAsync(int count);
  Future<int> getBadgeCountAsync();
}

/// Pure-Dart in-memory [ExpoNotificationsBridge] for unit tests and desktop/VM
/// execution.
class InMemoryExpoNotificationsBridge implements ExpoNotificationsBridge {
  InMemoryExpoNotificationsBridge({
    this.permissionStatus = 'undetermined',
    this.nextPermissionStatus = 'granted',
    String initialExpoToken = 'ExponentPushToken[test-token]',
  }) : expoToken = initialExpoToken;

  String permissionStatus;
  String nextPermissionStatus;
  String expoToken;
  final List<String?> requestedProjectIds = [];
  final List<AndroidNotificationChannelConfig> channels = [];
  ForegroundPresentationOptions? foregroundOptions;
  int unregisterCalls = 0;

  final _received = <void Function(PushNotification)>{};
  final _responses = <void Function(PushNotification, String)>{};
  final _tokenListeners = <void Function(String)>{};
  final _scheduled = <String, ExpoScheduledNotificationRequest>{};
  final _presented = <String, PushNotification>{};
  int _badge = 0;
  int _seq = 1;

  int get activeListenerCount =>
      _received.length + _responses.length + _tokenListeners.length;

  void emitReceived(PushNotification notification) {
    _presented[notification.id] = notification;
    for (final listener in _received.toList()) {
      listener(notification);
    }
  }

  void emitAction(PushNotification notification, String actionId) {
    for (final listener in _responses.toList()) {
      listener(notification, actionId);
    }
  }

  void emitNativeTokenChange(String nativeToken) {
    for (final listener in _tokenListeners.toList()) {
      listener(nativeToken);
    }
  }

  @override
  Future<String> getPermissionsAsync() async => permissionStatus;

  @override
  Future<String> requestPermissionsAsync() async =>
      permissionStatus = nextPermissionStatus;

  @override
  Future<String> getExpoPushTokenAsync({String? projectId}) async {
    requestedProjectIds.add(projectId);
    return expoToken;
  }

  @override
  Future<void> unregisterForNotificationsAsync() async {
    unregisterCalls++;
  }

  @override
  Future<void> setNotificationChannelAsync(
    AndroidNotificationChannelConfig channel,
  ) async {
    channels.add(channel);
  }

  @override
  void setNotificationHandler(ForegroundPresentationOptions options) {
    foregroundOptions = options;
  }

  @override
  VoidCallback addNotificationReceivedListener(
    void Function(PushNotification notification) listener,
  ) {
    _received.add(listener);
    return () => _received.remove(listener);
  }

  @override
  VoidCallback addNotificationResponseReceivedListener(
    void Function(PushNotification notification, String actionId) listener,
  ) {
    _responses.add(listener);
    return () => _responses.remove(listener);
  }

  @override
  VoidCallback addPushTokenListener(
    void Function(String nativeToken) listener,
  ) {
    _tokenListeners.add(listener);
    return () => _tokenListeners.remove(listener);
  }

  @override
  Future<String> scheduleNotificationAsync({
    String? id,
    required String title,
    String? body,
    Map<String, Object?>? data,
    String? sound,
    int? badge,
    DateTime? triggerDate,
    String? channelId,
  }) async {
    final identifier = id ?? 'expo-local-${_seq++}';
    _scheduled[identifier] = ExpoScheduledNotificationRequest(
      identifier: identifier,
      title: title,
      body: body,
      data: data,
      sound: sound,
      badge: badge,
      triggerDate: triggerDate,
      channelId: channelId,
    );
    return identifier;
  }

  @override
  Future<void> cancelScheduledNotificationAsync(String id) async {
    _scheduled.remove(id);
  }

  @override
  Future<void> cancelAllScheduledNotificationsAsync() async {
    _scheduled.clear();
  }

  @override
  Future<List<ExpoScheduledNotificationRequest>>
  getAllScheduledNotificationsAsync() async => _scheduled.values.toList();

  @override
  Future<List<PushNotification>> getPresentedNotificationsAsync() async =>
      _presented.values.toList();

  @override
  Future<void> dismissNotificationAsync(String id) async {
    _presented.remove(id);
  }

  @override
  Future<void> dismissAllNotificationsAsync() async {
    _presented.clear();
  }

  @override
  Future<void> setBadgeCountAsync(int count) async {
    _badge = max(0, count);
  }

  @override
  Future<int> getBadgeCountAsync() async => _badge;
}

/// Configuration for [ReactNativePush].
class ReactNativePushConfig {
  const ReactNativePushConfig({
    this.platform = PushPlatform.android,
    this.androidChannelId,
    this.androidChannelName,
    this.androidChannelDescription,
    this.androidChannelImportance = AndroidChannelImportance.defaultLevel,
    this.projectId,
    this.easProjectIdFallback,
    this.handleForeground = true,
    this.foregroundPresentation = const ForegroundPresentationOptions(),
  });

  final PushPlatform platform;
  final String? androidChannelId;
  final String? androidChannelName;
  final String? androidChannelDescription;
  final AndroidChannelImportance androidChannelImportance;
  final String? projectId;
  final String? easProjectIdFallback;
  final bool handleForeground;
  final ForegroundPresentationOptions foregroundPresentation;
}

/// React Native / Expo push notifications provider implementing the full
/// [PushProviderBase] contract with Android channel setup, foreground
/// presentation handling, Expo + native token separation, local scheduling,
/// delivered notifications, badge management, and listener cleanup.
class ReactNativePush extends PushProviderBase {
  ReactNativePush({
    ExpoNotificationsBridge? bridge,
    this.config = const ReactNativePushConfig(),
    this.onError,
  }) : bridge = bridge ?? InMemoryExpoNotificationsBridge();

  final ExpoNotificationsBridge bridge;
  final ReactNativePushConfig config;
  final void Function(Object error, StackTrace stackTrace)? onError;

  PushToken? _currentToken;
  String? _currentDeviceToken;
  bool _androidChannelEnsured = false;
  bool _destroyed = false;
  final _subscriptions = <VoidCallback>{};

  @override
  PushPlatform get platform => config.platform;

  /// Latest raw native device token (FCM/APNs) observed on token rotation,
  /// tracked separately so it never clobbers the canonical Expo push token.
  String? get currentDeviceToken => _currentDeviceToken;

  PushPermission _mapPermission(String status) => switch (status) {
    'granted' => PushPermission.granted,
    'denied' => PushPermission.denied,
    'prompt' => PushPermission.prompt,
    'undetermined' || 'default' || _ => PushPermission.defaultStatus,
  };

  String? _resolveProjectId() =>
      (config.projectId != null && config.projectId!.isNotEmpty)
      ? config.projectId
      : (config.easProjectIdFallback != null &&
                config.easProjectIdFallback!.isNotEmpty
            ? config.easProjectIdFallback
            : null);

  Future<PushToken> _fetchExpoToken() async {
    final tokenValue = await bridge.getExpoPushTokenAsync(
      projectId: _resolveProjectId(),
    );
    final token = PushToken(
      platform,
      tokenValue,
      timestamp: DateTime.now().millisecondsSinceEpoch,
    );
    _currentToken = token;
    return token;
  }

  Future<void> _ensureAndroidChannel() async {
    if (platform != PushPlatform.android || _androidChannelEnsured) return;
    final channelId = config.androidChannelId;
    if (channelId == null || channelId.isEmpty) return;
    try {
      await bridge.setNotificationChannelAsync(
        AndroidNotificationChannelConfig(
          id: channelId,
          name: config.androidChannelName ?? channelId,
          description: config.androidChannelDescription,
          importance: config.androidChannelImportance,
        ),
      );
      _androidChannelEnsured = true;
    } catch (error, stackTrace) {
      onError?.call(error, stackTrace);
    }
  }

  VoidCallback _track(VoidCallback remover) {
    var removed = false;
    void cleanup() {
      if (removed) return;
      removed = true;
      _subscriptions.remove(cleanup);
      remover();
    }

    if (_destroyed) {
      cleanup();
    } else {
      _subscriptions.add(cleanup);
    }
    return cleanup;
  }

  @override
  Future<PushPermission> checkPermission() async =>
      _mapPermission(await bridge.getPermissionsAsync());

  @override
  Future<PushPermission> requestPermission() async =>
      _mapPermission(await bridge.requestPermissionsAsync());

  @override
  Future<PushToken> register({String? vapidPublicKey}) async {
    if (_destroyed) throw StateError('Push provider disposed');
    final token = await _fetchExpoToken();
    await _ensureAndroidChannel();
    return token;
  }

  @override
  Future<void> unregister() async {
    await bridge.unregisterForNotificationsAsync();
    _currentToken = null;
    _currentDeviceToken = null;
  }

  @override
  Future<PushToken?> getToken() async => _currentToken;

  @override
  VoidCallback onNotificationReceived(NotificationReceivedListener listener) {
    if (_destroyed) throw StateError('Push provider disposed');
    if (config.handleForeground) {
      bridge.setNotificationHandler(config.foregroundPresentation);
    }
    final remove = bridge.addNotificationReceivedListener((notification) {
      if (_destroyed) return;
      listener(
        NotificationReceivedEvent(notification: notification, foreground: true),
      );
    });
    return _track(remove);
  }

  @override
  VoidCallback onNotificationAction(NotificationActionListener listener) {
    if (_destroyed) throw StateError('Push provider disposed');
    final remove = bridge.addNotificationResponseReceivedListener((
      notification,
      actionId,
    ) {
      if (_destroyed) return;
      listener(
        NotificationActionEvent(notification: notification, actionId: actionId),
      );
    });
    return _track(remove);
  }

  @override
  VoidCallback onTokenChange(TokenChangeListener listener) {
    if (_destroyed) throw StateError('Push provider disposed');
    final remove = bridge.addPushTokenListener((nativeToken) {
      if (_destroyed) return;
      _currentDeviceToken = nativeToken;
      unawaited(
        _fetchExpoToken().then(
          (token) {
            if (!_destroyed) listener(token);
          },
          onError: (Object error, StackTrace stackTrace) {
            onError?.call(error, stackTrace);
          },
        ),
      );
    });
    return _track(remove);
  }

  @override
  Future<String> scheduleLocal(LocalNotificationOptions options) async {
    await _ensureAndroidChannel();
    final channelId = platform == PushPlatform.android
        ? (options.channelId ?? config.androidChannelId)
        : null;
    return bridge.scheduleNotificationAsync(
      id: options.id,
      title: options.title,
      body: options.body,
      data: options.extra,
      sound: options.sound != null && options.sound!.isNotEmpty
          ? options.sound
          : null,
      badge: options.badge,
      triggerDate: options.at,
      channelId: channelId,
    );
  }

  @override
  Future<void> cancelLocal(String id) =>
      bridge.cancelScheduledNotificationAsync(id);

  @override
  Future<void> cancelAllLocal() =>
      bridge.cancelAllScheduledNotificationsAsync();

  @override
  Future<List<LocalNotificationOptions>> getPendingLocal() async {
    final pending = await bridge.getAllScheduledNotificationsAsync();
    return [
      for (final req in pending)
        LocalNotificationOptions(
          id: req.identifier,
          title: req.title,
          body: req.body,
          at: req.triggerDate,
          extra: req.data,
          sound: req.sound,
          badge: req.badge,
          channelId: req.channelId,
        ),
    ];
  }

  @override
  Future<List<PushNotification>> getDelivered() =>
      bridge.getPresentedNotificationsAsync();

  @override
  Future<void> removeDelivered(List<String> ids) async {
    await Future.wait([
      for (final id in ids) bridge.dismissNotificationAsync(id),
    ]);
  }

  @override
  Future<void> removeAllDelivered() => bridge.dismissAllNotificationsAsync();

  @override
  Future<void> setBadge(int count) => bridge.setBadgeCountAsync(max(0, count));

  @override
  Future<int> getBadge() => bridge.getBadgeCountAsync();

  @override
  Future<void> clearBadge() => bridge.setBadgeCountAsync(0);

  @override
  void destroy() {
    if (_destroyed) return;
    _destroyed = true;
    for (final cleanup in _subscriptions.toList()) {
      cleanup();
    }
    _subscriptions.clear();
  }
}

/// Factory matching upstream `createReactNativePushProvider`.
ReactNativePush createReactNativePushProvider({
  ExpoNotificationsBridge? bridge,
  ReactNativePushConfig config = const ReactNativePushConfig(),
  void Function(Object error, StackTrace stackTrace)? onError,
}) => ReactNativePush(bridge: bridge, config: config, onError: onError);
