import 'package:molecule_core/molecule_core.dart' show t;

import 'dart:math' show max;

import 'package:material_ui/material_ui.dart';

import 'badge.dart';
import 'haptics.dart';
import 'splash.dart';
import 'share.dart';
import 'keyboard.dart';
import 'status_bar.dart';

/// A Capacitor plugin proxy. Arguments and results are JSON values.
abstract interface class CapacitorPlugin {
  Future<Map<String, Object?>> call(
    String method, [
    Map<String, Object?>? arguments,
  ]);
}

class CapacitorHaptics extends NativeHaptics {
  CapacitorHaptics(this.plugin, {this.webVibrate, super.pause});
  final CapacitorPlugin? plugin;
  final void Function(List<int> pattern)? webVibrate;
  @override
  Future<bool> isSupported() async => plugin != null || webVibrate != null;
  @override
  Future<void> impact([ImpactStyle style = ImpactStyle.medium]) async {
    final (level, ms) = switch (style) {
      ImpactStyle.light || ImpactStyle.soft => ('LIGHT', 10),
      ImpactStyle.rigid || ImpactStyle.heavy => ('HEAVY', 35),
      _ => ('MEDIUM', 20),
    };
    if (plugin == null) {
      webVibrate?.call([ms]);
      return;
    }
    await plugin!.call('impact', {'style': level});
  }

  @override
  Future<void> notification([
    HapticNotification type = HapticNotification.success,
  ]) async {
    if (plugin == null) {
      webVibrate?.call(type == HapticNotification.error ? [40, 30, 40] : [25]);
      return;
    }
    await plugin!.call('notification', {'type': type.name.toUpperCase()});
  }

  @override
  Future<void> selection() async {
    if (plugin == null) {
      webVibrate?.call([8]);
      return;
    }
    await plugin!.call('selectionStart');
    try {
      await plugin!.call('selectionChanged');
    } finally {
      await plugin!.call('selectionEnd');
    }
  }

  @override
  Future<void> vibrate([
    Duration duration = const Duration(milliseconds: 300),
  ]) async {
    if (plugin == null) {
      webVibrate?.call([duration.inMilliseconds]);
      return;
    }
    await plugin!.call('vibrate', {'duration': duration.inMilliseconds});
  }
}

class CapacitorSplash extends ChangeNotifier implements SplashScreenProvider {
  CapacitorSplash(this.plugin, {SplashConfig config = const SplashConfig()})
    : _config = config;
  final CapacitorPlugin plugin;
  SplashConfig _config;
  bool _visible = false, _animating = false, _showing = false;
  int _revision = 0;
  Duration _transition = Duration.zero;
  @override
  SplashConfig get config => _config;
  @override
  bool get visible => _visible;
  @override
  bool get animating => _animating;
  @override
  bool get showing => _showing;
  @override
  Duration get transition => _transition;
  @override
  SplashCapabilities get capabilities => (
    supported: true,
    spinnerSupported: true,
    configurable: true,
    dynamicBackground: false,
  );
  @override
  void configure(SplashConfig config) {
    _config = config;
    notifyListeners();
  }

  Future<void> _change(
    bool show,
    Duration duration,
    Map<String, Object?> args,
  ) async {
    final revision = ++_revision;
    _transition = duration;
    _animating = true;
    _showing = show;
    notifyListeners();
    try {
      await plugin.call(show ? 'show' : 'hide', args);
      if (revision == _revision) _visible = show;
    } finally {
      if (revision == _revision) {
        _animating = false;
        _showing = false;
        notifyListeners();
      }
    }
  }

  @override
  Future<void> show({
    bool? autoHide,
    Duration? duration,
    Duration? fadeIn,
    Duration? fadeOut,
  }) => _change(true, fadeIn ?? config.fadeIn, {
    'autoHide': autoHide ?? config.autoHide,
    'showDuration': (duration ?? config.duration).inMilliseconds,
    'fadeInDuration': (fadeIn ?? config.fadeIn).inMilliseconds,
    'fadeOutDuration': (fadeOut ?? config.fadeOut).inMilliseconds,
  });
  @override
  Future<void> hide({Duration? fadeOut}) => _change(
    false,
    fadeOut ?? config.fadeOut,
    {'fadeOutDuration': (fadeOut ?? config.fadeOut).inMilliseconds},
  );
  @override
  void dispose() {
    _revision++;
    super.dispose();
  }
}

enum BarAnimation { none, fade, slide }

class CapacitorStatusBar extends ChangeNotifier implements StatusBarProvider {
  CapacitorStatusBar(
    this.plugin, {
    required this.platform,
    required StatusState initial,
  }) : _state = initial;
  final CapacitorPlugin plugin;
  final String platform;
  StatusState _state;
  @override
  StatusState get state => _state;
  @override
  StatusCapabilities get capabilities {
    final native = platform == 'android' || platform == 'ios';
    return (
      supported: native,
      canSetBackgroundColor: platform == 'android',
      canSetStyle: native,
      canSetVisibility: native,
      canSetOverlay: native,
      supportsAnimation: platform == 'ios',
    );
  }

  void _commit({
    bool? visible,
    Color? background,
    Brightness? style,
    bool? overlay,
  }) {
    _state = (
      visible: visible ?? state.visible,
      background: background ?? state.background,
      style: style ?? state.style,
      overlay: overlay ?? state.overlay,
      height: 0,
    );
    notifyListeners();
  }

  Future<void> refresh() async {
    final info = await plugin.call('getInfo');
    final hex = (info['color'] as String?)?.replaceFirst('#', '');
    _commit(
      visible: info['visible'] as bool?,
      overlay: info['overlays'] as bool?,
      style: switch ((info['style'] as String?)?.toUpperCase()) {
        'DARK' => Brightness.light,
        'LIGHT' => Brightness.dark,
        _ => null,
      },
      background: hex == null || hex.isEmpty
          ? null
          : Color(int.parse(hex.length == 6 ? 'ff$hex' : hex, radix: 16)),
    );
  }

  @override
  Future<void> configure({
    bool? visible,
    Color? background,
    Brightness? style,
    bool? overlay,
    BarAnimation animation = BarAnimation.none,
  }) async {
    if (background != null) {
      final rgb = (background.toARGB32() & 0xffffff)
          .toRadixString(16)
          .padLeft(6, '0');
      await plugin.call('setBackgroundColor', {'color': '#$rgb'});
      _commit(background: background);
    }
    if (style != null) {
      await plugin.call('setStyle', {
        'style': style == Brightness.light ? 'DARK' : 'LIGHT',
      });
      _commit(style: style);
    }
    if (visible != null) {
      await plugin.call(visible ? 'show' : 'hide', {
        'animation': animation.name.toUpperCase(),
      });
      _commit(visible: visible);
    }
    if (overlay != null) {
      await plugin.call('setOverlaysWebView', {'overlay': overlay});
      _commit(overlay: overlay);
    }
  }
}

class CapacitorBadge implements BadgeProvider {
  CapacitorBadge(this.plugin, {this.webBadge});
  final CapacitorPlugin? plugin;
  final Future<void> Function(int)? webBadge;
  int _count = 0;
  Future<void> _tail = Future.value();
  Future<T> _queue<T>(Future<T> Function() op) {
    final result = _tail.then((_) => op());
    _tail = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }

  Future<void> _write(int n) async {
    final count = max(0, n);
    if (plugin == null) {
      await webBadge?.call(count);
    } else if (count == 0) {
      await plugin!.call('clear');
    } else {
      await plugin!.call('set', {'count': count});
    }
    _count = count;
  }

  Future<int> _read() async {
    if (plugin != null) _count = (await plugin!.call('get'))['count'] as int;
    return _count;
  }

  @override
  Future<void> set(int count) => _queue(() => _write(count));
  @override
  Future<int> get() => _queue(_read);
  @override
  Future<void> clear() => set(0);
  @override
  Future<int> increment([int amount = 1]) => _queue(() async {
    if (plugin != null && amount == 1) {
      await plugin!.call('increase');
      return _read();
    }
    await _write(await _read() + amount);
    return _count;
  });
  @override
  Future<int> decrement([int amount = 1]) => _queue(() async {
    final current = await _read();
    if (plugin != null && amount == 1 && current > 1) {
      await plugin!.call('decrease');
      return _read();
    }
    await _write(current - amount);
    return _count;
  });
  @override
  Future<bool> isSupported() async => plugin == null
      ? webBadge != null
      : (await plugin!.call('isSupported'))['isSupported'] == true;
  Future<BadgePermission> _permission(String method) async {
    if (plugin == null)
      return webBadge != null
          ? BadgePermission.granted
          : BadgePermission.unsupported;
    return switch ((await plugin!.call(method))['display']) {
      'prompt' || 'prompt-with-rationale' => BadgePermission.prompt,
      'granted' => BadgePermission.granted,
      'denied' => BadgePermission.denied,
      _ => BadgePermission.unsupported,
    };
  }

  @override
  Future<BadgePermission> getPermissionStatus() =>
      _permission('checkPermissions');
  @override
  Future<BadgePermission> requestPermission() =>
      _permission('requestPermissions');
  @override
  Future<BadgeState> getState() async => (
    count: await get(),
    supported: await isSupported(),
    permissionGranted: await getPermissionStatus() == BadgePermission.granted,
  );
  @override
  Future<BadgeCapabilities> getCapabilities() async {
    final supported = await isSupported();
    return (
      supported: supported,
      requiresPermission: plugin != null,
      maxCount: null,
      supportsText: false,
      canClear: supported,
    );
  }
}

class CapacitorShare implements TitleShareProvider {
  CapacitorShare._(this.plugin, this.webShare, this.capabilities);
  final CapacitorPlugin? plugin;
  final Future<void> Function(Map<String, Object?>)? webShare;
  @override
  final ShareCapabilities capabilities;
  static Future<CapacitorShare> open(
    CapacitorPlugin? plugin, {
    Future<void> Function(Map<String, Object?>)? webShare,
  }) async {
    final supported = plugin == null
        ? webShare != null
        : (await plugin.call('canShare'))['value'] == true;
    final files = supported && plugin != null;
    return CapacitorShare._(plugin, webShare, (
      supported: supported,
      fileSharing: files,
      multipleFiles: files,
    ));
  }

  @override
  Future<ShareResult> share(ShareOptions options) async {
    if (!canShareContent(options))
      return (
        completed: false,
        activityType: null,
        error: t(
          'share.error.unsupported',
          defaultValue: 'This content cannot be shared.',
        ),
      );
    final data = <String, Object?>{
      if (options.title != null) 'title': options.title,
      if (options.text != null) 'text': options.text,
      if (options.url != null) 'url': options.url.toString(),
    };
    try {
      if (plugin == null) {
        await webShare!(data);
        return (completed: true, activityType: null, error: null);
      }
      final result = await plugin!.call('share', {
        ...data,
        if (options.dialogTitle != null) 'dialogTitle': options.dialogTitle,
        if (options.files.isNotEmpty)
          'files': [for (final f in options.files) f.path],
      });
      return (
        completed: true,
        activityType: result['activityType'] as String?,
        error: null,
      );
    } catch (e) {
      final message = e.toString();
      return (
        completed: false,
        activityType: null,
        error:
            RegExp('AbortError|cancel', caseSensitive: false).hasMatch(message)
            ? null
            : message,
      );
    }
  }
}

typedef RemovePluginListener = Future<void> Function();

abstract interface class CapacitorEvents implements CapacitorPlugin {
  Future<RemovePluginListener> listen(
    String event,
    void Function(Map<String, Object?> payload) receive,
  );
}

class CapacitorKeyboard extends ChangeNotifier implements KeyboardProvider {
  CapacitorKeyboard._(this.plugin, this.platform, this.screenHeight);
  final CapacitorEvents plugin;
  final String platform;
  final double Function() screenHeight;
  final _removers = <RemovePluginListener>[];
  final _show = <ValueChanged<double>>{};
  final _hide = <VoidCallback>{};
  final _height = <ValueChanged<double>>{};
  bool _closed = false;
  bool _visible = false;
  double _pixels = 0;
  static Future<CapacitorKeyboard> open(
    CapacitorEvents plugin, {
    required String platform,
    required double Function() screenHeight,
  }) async {
    final keyboard = CapacitorKeyboard._(plugin, platform, screenHeight);
    try {
      keyboard._removers.add(
        await plugin.listen(
          'keyboardWillShow',
          (data) =>
              keyboard._event(true, (data['keyboardHeight'] as num).toDouble()),
        ),
      );
      keyboard._removers.add(
        await plugin.listen(
          'keyboardWillHide',
          (_) => keyboard._event(false, 0),
        ),
      );
      return keyboard;
    } catch (_) {
      await keyboard.close();
      rethrow;
    }
  }

  void _event(bool visible, double pixels) {
    if (_closed) return;
    _visible = visible;
    _pixels = pixels;
    notifyListeners();
    if (visible) {
      for (final callback in _show.toList()) {
        callback(pixels);
      }
    } else {
      for (final callback in _hide.toList()) {
        callback();
      }
    }
    for (final callback in _height.toList()) {
      callback(pixels);
    }
  }

  @override
  KeyboardState get state =>
      (isVisible: _visible, height: _pixels, screenHeight: screenHeight());
  @override
  KeyboardCapabilities get capabilities {
    final ios = platform == 'ios', native = ios || platform == 'android';
    return (
      supported: native,
      canShowHide: native,
      canSetResizeMode: ios,
      canSetStyle: ios,
      canControlAccessoryBar: ios,
      canControlScroll: ios,
    );
  }

  @override
  Future<void> show() async {
    await plugin.call('show');
    if (!_closed && !_visible) {
      _visible = true;
      notifyListeners();
    }
  }

  @override
  Future<void> hide() async {
    await plugin.call('hide');
    if (!_closed && _visible) {
      _visible = false;
      _pixels = 0;
      notifyListeners();
    }
  }

  @override
  Future<void> toggle() => _visible ? hide() : show();
  @override
  KeyboardResizeMode get resizeMode => _resize;
  KeyboardResizeMode _resize = KeyboardResizeMode.native;
  @override
  Future<void> setResizeMode(KeyboardResizeMode mode) async {
    await plugin.call('setResizeMode', {'mode': mode.name});
    if (!_closed) {
      _resize = mode;
      notifyListeners();
    }
  }

  @override
  Brightness? get style => _style;
  Brightness? _style;
  @override
  Future<void> setStyle(Brightness? value) async {
    await plugin.call('setStyle', {
      'style': value?.name.toUpperCase() ?? 'DEFAULT',
    });
    if (!_closed) {
      _style = value;
      notifyListeners();
    }
  }

  @override
  bool get accessoryVisible => _accessory;
  bool _accessory = true;
  @override
  Future<void> setAccessoryBar(bool visible) async {
    await plugin.call('setAccessoryBarVisible', {'isVisible': visible});
    if (!_closed) {
      _accessory = visible;
      notifyListeners();
    }
  }

  @override
  EdgeInsets get scrollPadding => _padding;
  EdgeInsets _padding = EdgeInsets.zero;
  @override
  Future<void> setScroll(bool enabled, {double padding = 0}) async {
    await plugin.call('setScroll', {'isDisabled': !enabled});
    if (!_closed) {
      _padding = enabled ? EdgeInsets.all(padding) : EdgeInsets.zero;
      notifyListeners();
    }
  }

  @override
  VoidCallback onShow(ValueChanged<double> callback) {
    _show.add(callback);
    return () => _show.remove(callback);
  }

  @override
  VoidCallback onHide(VoidCallback callback) {
    _hide.add(callback);
    return () => _hide.remove(callback);
  }

  @override
  VoidCallback onHeightChange(ValueChanged<double> callback) {
    _height.add(callback);
    return () => _height.remove(callback);
  }

  Future<void>? _closing;
  Future<void> close() {
    dispose();
    return _closing!;
  }

  @override
  void dispose() {
    if (_closed) return;
    _closed = true;
    _show.clear();
    _hide.clear();
    _height.clear();
    super.dispose();
    _closing = Future.wait([
      for (final remove in _removers) Future.sync(remove),
    ]).then((_) {});
  }
}
