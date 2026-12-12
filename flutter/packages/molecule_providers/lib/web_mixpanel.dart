import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart';

import 'src/telemetry.dart';
import 'src/vendor_analytics.dart';

/// Browser analytics provider backed by the real `mixpanel-browser` SDK loaded
/// on `globalThis.mixpanel`.
class WebMixpanelProvider implements AnalyticsProvider {
  WebMixpanelProvider({
    String? token,
    bool debug = false,
    String? apiHost,
    String? apiMethod,
    String? persistence,
    bool? batchRequests,
    bool ignoreDnt = true,
    void Function(String message)? onWarning,
  }) : _enabled = token != null && token.trim().isNotEmpty {
    if (!_enabled) {
      (onWarning ?? debugPrint)(
        '[analytics] Mixpanel token not configured — analytics events will NOT be delivered. '
        'Pass token (canonical source: VITE_MIXPANEL_TOKEN) or skip bonding the provider.',
      );
      return;
    }

    final sdk = _requireSdk();
    final initConfig = <String, Object?>{
      'debug': debug,
      'track_pageview': false,
      'ignore_dnt': ignoreDnt,
      if (batchRequests != null) 'batch_requests': batchRequests,
      if (apiHost != null) 'api_host': apiHost,
      if (apiMethod != null) 'api_method': apiMethod,
      if (persistence != null) 'persistence': persistence,
    }.jsify()!;
    sdk.callMethod<JSAny?>('init'.toJS, token!.trim().toJS, initConfig);

    final scrubFn = ((JSAny? payload) {
      if (payload == null) return payload;
      final dartValue = payload.dartify();
      return scrubAnalyticsSdkPayload(dartValue).jsify();
    }).toJS;

    final existingHooks = sdk.callMethod<JSAny?>(
      'get_config'.toJS,
      'hooks'.toJS,
    );
    final hooks = JSObject();
    if (existingHooks != null && existingHooks.isA<JSObject>()) {
      final existingObj = existingHooks as JSObject;
      hooks['before_send_events'] = _appendHook(
        existingObj['before_send_events'],
        scrubFn,
      );
      hooks['before_send_people'] = _appendHook(
        existingObj['before_send_people'],
        scrubFn,
      );
      hooks['before_send_groups'] = _appendHook(
        existingObj['before_send_groups'],
        scrubFn,
      );
    } else {
      hooks['before_send_events'] = scrubFn;
      hooks['before_send_people'] = scrubFn;
      hooks['before_send_groups'] = scrubFn;
    }
    final cfgUpdate = JSObject();
    cfgUpdate['hooks'] = hooks;
    sdk.callMethod<JSAny?>('set_config'.toJS, cfgUpdate);
  }

  final bool _enabled;

  static JSObject _requireSdk() {
    final sdk = globalContext['mixpanel'];
    if (sdk == null || !sdk.isA<JSObject>()) {
      throw StateError(
        'mixpanel-browser SDK not loaded on globalThis.mixpanel',
      );
    }
    return sdk as JSObject;
  }

  static JSArray<JSFunction> _appendHook(JSAny? existing, JSFunction hook) {
    final list = <JSFunction>[];
    if (existing != null && existing.isA<JSArray<JSAny?>>()) {
      for (final item in (existing as JSArray<JSAny?>).toDart) {
        if (item != null && item.isA<JSFunction>()) {
          list.add(item as JSFunction);
        }
      }
    } else if (existing != null && existing.isA<JSFunction>()) {
      list.add(existing as JSFunction);
    }
    list.add(hook);
    return list.toJS;
  }

  void register(Properties properties) {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>(
      'register'.toJS,
      redact(properties).jsify()!,
    );
  }

  void optOutTracking() {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>('opt_out_tracking'.toJS);
  }

  void optInTracking() {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>('opt_in_tracking'.toJS);
  }

  bool hasOptedOutTracking() {
    if (!_enabled) return true;
    final result = _requireSdk().callMethod<JSAny?>(
      'has_opted_out_tracking'.toJS,
    );
    return result != null &&
        result.isA<JSBoolean>() &&
        (result as JSBoolean).toDart;
  }

  void optOutCapturing() => optOutTracking();

  void optInCapturing() => optInTracking();

  bool hasOptedOutCapturing() => hasOptedOutTracking();

  void alias(String aliasId, [String? originalId]) {
    if (!_enabled) return;
    if (originalId != null) {
      _requireSdk().callMethod<JSAny?>(
        'alias'.toJS,
        aliasId.toJS,
        originalId.toJS,
      );
    } else {
      _requireSdk().callMethod<JSAny?>('alias'.toJS, aliasId.toJS);
    }
  }

  @override
  Future<void> identify(
    String userId, {
    String? email,
    String? name,
    Properties traits = const {},
  }) async {
    if (!_enabled) return;
    final sdk = _requireSdk();
    sdk.callMethod<JSAny?>('identify'.toJS, userId.toJS);
    final people = sdk['people'] as JSObject;
    final profile = redact({
      if (email != null) r'$email': email,
      if (name != null) r'$name': name,
      ...traits,
    });
    people.callMethod<JSAny?>('set'.toJS, profile.jsify()!);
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
    final props = redact(properties);
    _requireSdk().callMethod<JSAny?>('track'.toJS, event.toJS, props.jsify()!);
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
      if (name != null) 'page_name': name,
      if (category != null) 'page_category': category,
      if (url != null) 'page_url': url.toString(),
      'page_path': Uri.parse(path).path,
      if (referrer != null) 'page_referrer': referrer.toString(),
      ...properties,
    });
    _requireSdk().callMethod<JSAny?>(
      'track'.toJS,
      'Page View'.toJS,
      props.jsify()!,
    );
  }

  @override
  Future<void> group(String groupId, {Properties traits = const {}}) async {
    if (!_enabled) return;
    final sdk = _requireSdk();
    sdk.callMethod<JSAny?>('set_group'.toJS, 'company'.toJS, groupId.toJS);
    if (traits.isNotEmpty) {
      final groupObj = sdk.callMethod<JSObject>(
        'get_group'.toJS,
        'company'.toJS,
        groupId.toJS,
      );
      groupObj.callMethod<JSAny?>('set'.toJS, redact(traits).jsify()!);
    }
  }

  @override
  Future<void> reset() async {
    if (!_enabled) return;
    _requireSdk().callMethod<JSAny?>('reset'.toJS);
  }

  @override
  Future<void> flush() async {}
}
