import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart';

import 'src/telemetry.dart';
import 'src/vendor_analytics.dart';

@JS('Date')
extension type _JsDate._(JSObject _) implements JSObject {
  external _JsDate(int millisecondsSinceEpoch);
}

/// Browser analytics provider backed by the real `posthog-js` SDK loaded on
/// `globalThis.posthog`.
class WebPostHogProvider implements AnalyticsProvider {
  WebPostHogProvider({
    String? apiKey,
    String? host,
    bool autocapture = false,
    bool disableExternalDependencyLoading = true,
    bool disableSurveys = true,
    bool disableSessionRecording = true,
    bool advancedDisableFeatureFlags = false,
    void Function(String message)? onWarning,
  }) : _enabled = apiKey != null && apiKey.trim().isNotEmpty {
    if (!_enabled) {
      (onWarning ?? debugPrint)(
        '[analytics] PostHog API key not configured — analytics events will NOT be delivered. '
        'Pass apiKey (canonical source: VITE_POSTHOG_KEY) or skip bonding the provider.',
      );
      return;
    }

    final sdk = _requireSdk();
    final loaded = sdk['__loaded'];
    if (loaded != null &&
        loaded.isA<JSBoolean>() &&
        (loaded as JSBoolean).toDart) {
      (onWarning ?? debugPrint)(
        '[analytics] PostHog is already initialized — subsequent options (host/autocapture) will be ignored.',
      );
    }

    final scrubHook = ((JSAny? event) {
      if (event == null) return event;
      final dartValue = event.dartify();
      return scrubAnalyticsSdkPayload(dartValue).jsify();
    }).toJS;

    final config = JSObject();
    if (host != null && host.isNotEmpty) config['api_host'] = host.toJS;
    config['autocapture'] = autocapture.toJS;
    config['capture_pageview'] = false.toJS;
    config['capture_pageleave'] = false.toJS;
    config['disable_external_dependency_loading'] =
        disableExternalDependencyLoading.toJS;
    config['disable_surveys'] = disableSurveys.toJS;
    config['disable_session_recording'] = disableSessionRecording.toJS;
    config['advanced_disable_feature_flags'] = advancedDisableFeatureFlags.toJS;
    config['before_send'] = scrubHook;

    sdk.callMethod<JSAny?>('init'.toJS, apiKey!.trim().toJS, config);

    final sdkConfig = sdk['config'];
    if (sdkConfig != null && sdkConfig.isA<JSObject>()) {
      final beforeSend = (sdkConfig as JSObject)['before_send'];
      if (beforeSend != scrubHook && sdk.has('set_config')) {
        final hooks = <JSFunction>[];
        if (beforeSend != null && beforeSend.isA<JSArray<JSAny?>>()) {
          for (final item in (beforeSend as JSArray<JSAny?>).toDart) {
            if (item != null && item.isA<JSFunction>()) {
              hooks.add(item as JSFunction);
            }
          }
        } else if (beforeSend != null && beforeSend.isA<JSFunction>()) {
          hooks.add(beforeSend as JSFunction);
        }
        hooks.add(scrubHook);
        final update = JSObject();
        update['before_send'] = hooks.toJS;
        sdk.callMethod<JSAny?>('set_config'.toJS, update);
      }
    }
  }

  final bool _enabled;

  static JSObject _requireSdk() {
    final sdk = globalContext['posthog'];
    if (sdk == null || !sdk.isA<JSObject>()) {
      throw StateError('posthog-js SDK not loaded on globalThis.posthog');
    }
    return sdk as JSObject;
  }

  void register(Properties properties) {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>(
      'register'.toJS,
      redact(properties).jsify()!,
    );
  }

  void optOutCapturing() {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>('opt_out_capturing'.toJS);
  }

  void optInCapturing() {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>('opt_in_capturing'.toJS);
  }

  bool hasOptedOutCapturing() {
    if (!_enabled) return true;
    final res = _requireSdk().callMethod<JSAny?>(
      'has_opted_out_capturing'.toJS,
    );
    return res != null && res.isA<JSBoolean>() && (res as JSBoolean).toDart;
  }

  bool isFeatureEnabled(String key) {
    if (!_enabled) return false;
    final res = _requireSdk().callMethod<JSAny?>(
      'isFeatureEnabled'.toJS,
      key.toJS,
    );
    return res != null && res.isA<JSBoolean>() && (res as JSBoolean).toDart;
  }

  Object? getFeatureFlag(String key) {
    if (!_enabled) return null;
    return _requireSdk()
        .callMethod<JSAny?>('getFeatureFlag'.toJS, key.toJS)
        ?.dartify();
  }

  @override
  Future<void> identify(
    String userId, {
    String? email,
    String? name,
    Properties traits = const {},
  }) async {
    if (!_enabled) return;
    final profile = redact({
      if (email != null) 'email': email,
      if (name != null) 'name': name,
      ...traits,
    });
    _requireSdk().callMethod<JSAny?>(
      'identify'.toJS,
      userId.toJS,
      profile.jsify()!,
    );
  }

  @override
  Future<void> track(
    String event, {
    String? userId,
    String? anonymousId,
    DateTime? timestamp,
    Properties properties = const {},
  }) async {
    if (!_enabled) return;
    final props = redact(properties).jsify()!;
    if (timestamp != null) {
      final opts = JSObject();
      opts['timestamp'] = _JsDate(timestamp.millisecondsSinceEpoch);
      _requireSdk().callMethod<JSAny?>('capture'.toJS, event.toJS, props, opts);
    } else {
      _requireSdk().callMethod<JSAny?>('capture'.toJS, event.toJS, props);
    }
  }

  @override
  Future<void> page(
    String path, {
    String? name,
    String? category,
    Uri? url,
    Uri? referrer,
    Properties properties = const {},
  }) async {
    if (!_enabled) return;
    final props = redact({
      if (url != null) r'$current_url': url.toString(),
      r'$pathname': Uri.parse(path).path,
      if (referrer != null) r'$referrer': referrer.toString(),
      if (name != null) 'page_name': name,
      if (category != null) 'page_category': category,
      ...properties,
    });
    _requireSdk().callMethod<JSAny?>(
      'capture'.toJS,
      r'$pageview'.toJS,
      props.jsify()!,
    );
  }

  @override
  Future<void> group(String groupId, {Properties traits = const {}}) async {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>(
      'group'.toJS,
      'company'.toJS,
      groupId.toJS,
      redact(traits).jsify()!,
    );
  }

  @override
  Future<void> reset() async {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>('reset'.toJS);
  }

  @override
  Future<void> flush() async {}
}
