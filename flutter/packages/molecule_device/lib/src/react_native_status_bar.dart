import 'package:material_ui/material_ui.dart';

import 'capacitor.dart' show BarAnimation;
import 'status_bar.dart';

/// Native bridge matching React Native `StatusBar` and `Platform.OS`.
abstract interface class ReactNativeStatusBarBridge {
  /// `'ios'`, `'android'`, or `'web'`.
  String get platform;
  double? get currentHeight;
  void setBackgroundColor(String color, {bool animated = true});
  void setBarStyle(String style, {bool animated = true});
  void setHidden(bool hidden, {String animation = 'none'});
  void setTranslucent(bool translucent);
}

/// Configuration for [ReactNativeStatusBar].
class ReactNativeStatusBarConfig {
  const ReactNativeStatusBarConfig({
    this.animated = true,
    this.initialStyle,
    this.initialBackground,
  });

  final bool animated;
  final Brightness? initialStyle;
  final Color? initialBackground;
}

String _colorToHex(Color color) {
  final rgb = (color.toARGB32() & 0xffffff).toRadixString(16).padLeft(6, '0');
  return '#$rgb';
}

String _toReactNativeBarStyle(Brightness? style) => switch (style) {
  Brightness.dark => 'dark-content',
  Brightness.light => 'light-content',
  null => 'default',
};

/// React Native status bar provider backed by `StatusBar` and `Platform`.
class ReactNativeStatusBar extends ChangeNotifier implements StatusBarProvider {
  ReactNativeStatusBar(
    this.bridge, {
    this.config = const ReactNativeStatusBarConfig(),
  }) : _style = config.initialStyle ?? Brightness.dark,
       _background = config.initialBackground ?? const Color(0xFF000000) {
    _applyInitialConfig();
  }

  final ReactNativeStatusBarBridge bridge;
  final ReactNativeStatusBarConfig config;

  bool _visible = true;
  Color _background;
  Brightness _style;
  bool _overlay = false;

  void _applyInitialConfig() {
    try {
      if (config.initialStyle != null) {
        bridge.setBarStyle(
          _toReactNativeBarStyle(config.initialStyle),
          animated: config.animated,
        );
      }
      if (config.initialBackground != null && bridge.platform == 'android') {
        bridge.setBackgroundColor(
          _colorToHex(config.initialBackground!),
          animated: config.animated,
        );
      }
    } catch (_) {
      // Best-effort initial sync; snapshot already holds the configured state.
    }
  }

  @override
  StatusState get state => (
    visible: _visible,
    background: _background,
    style: _style,
    overlay: _overlay,
    height: bridge.currentHeight ?? 0,
  );

  @override
  StatusCapabilities get capabilities {
    final isAndroid = bridge.platform == 'android';
    return (
      supported: true,
      canSetBackgroundColor: isAndroid,
      canSetStyle: true,
      canSetVisibility: true,
      canSetOverlay: isAndroid,
      supportsAnimation: true,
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
      bridge.setBackgroundColor(
        _colorToHex(background),
        animated: config.animated,
      );
      _background = background;
    }
    if (style != null) {
      bridge.setBarStyle(
        _toReactNativeBarStyle(style),
        animated: config.animated,
      );
      _style = style;
    }
    if (visible != null) {
      bridge.setHidden(!visible, animation: animation.name);
      _visible = visible;
    }
    if (overlay != null) {
      bridge.setTranslucent(overlay);
      _overlay = overlay;
    }
    notifyListeners();
  }

  /// Sets the native bar style back to React Native's `'default'` style.
  Future<void> resetStyle() async {
    bridge.setBarStyle('default', animated: config.animated);
    notifyListeners();
  }
}
