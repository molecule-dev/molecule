import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart' show EdgeInsets;

import 'keyboard.dart';

/// Native bridge matching React Native `Keyboard` and `Dimensions`.
abstract interface class ReactNativeKeyboardBridge {
  void dismiss();
  double get screenHeight;
  VoidCallback addListener(
    String event,
    void Function(Map<String, Object?> payload) listener,
  );
}

typedef ReactNativeKeyboardEvent = ({
  double keyboardHeight,
  Duration? animationDuration,
});

/// React Native keyboard provider backed by `Keyboard` and `Dimensions`.
class ReactNativeKeyboard extends ChangeNotifier implements KeyboardProvider {
  ReactNativeKeyboard(this.bridge) {
    _removers.add(bridge.addListener('keyboardDidShow', _handleShow));
    _removers.add(bridge.addListener('keyboardDidHide', _handleHide));
  }

  final ReactNativeKeyboardBridge bridge;
  final _removers = <VoidCallback>[];
  final _showListeners = <ValueChanged<double>>{};
  final _hideListeners = <VoidCallback>{};
  final _heightListeners = <ValueChanged<double>>{};
  final _showEventListeners = <ValueChanged<ReactNativeKeyboardEvent>>{};
  final _hideEventListeners = <ValueChanged<Duration?>>{};

  bool _visible = false;
  double _height = 0;
  bool _disposed = false;

  void _handleShow(Map<String, Object?> payload) {
    if (_disposed) return;
    final end = payload['endCoordinates'];
    final height = end is Map && end['height'] is num
        ? (end['height'] as num).toDouble()
        : 0.0;
    final rawDuration = payload['duration'];
    final duration = rawDuration is num
        ? Duration(milliseconds: rawDuration.round())
        : null;
    _visible = true;
    _height = height;
    notifyListeners();
    for (final cb in _showListeners.toList()) {
      cb(height);
    }
    for (final cb in _showEventListeners.toList()) {
      cb((keyboardHeight: height, animationDuration: duration));
    }
    for (final cb in _heightListeners.toList()) {
      cb(height);
    }
  }

  void _handleHide(Map<String, Object?> payload) {
    if (_disposed) return;
    final rawDuration = payload['duration'];
    final duration = rawDuration is num
        ? Duration(milliseconds: rawDuration.round())
        : null;
    _visible = false;
    _height = 0;
    notifyListeners();
    for (final cb in _hideListeners.toList()) {
      cb();
    }
    for (final cb in _hideEventListeners.toList()) {
      cb(duration);
    }
    for (final cb in _heightListeners.toList()) {
      cb(0);
    }
  }

  @override
  KeyboardState get state => (
    isVisible: _visible,
    height: _height,
    screenHeight: bridge.screenHeight - _height,
  );

  @override
  KeyboardCapabilities get capabilities => (
    supported: true,
    canShowHide: false,
    canSetResizeMode: false,
    canSetStyle: false,
    canControlAccessoryBar: false,
    canControlScroll: false,
  );

  @override
  Future<void> show() async {
    // React Native does not support programmatic keyboard show.
  }

  @override
  Future<void> hide() async {
    bridge.dismiss();
  }

  @override
  Future<void> toggle() async {
    if (_visible) {
      await hide();
    }
  }

  @override
  KeyboardResizeMode get resizeMode => KeyboardResizeMode.native;

  @override
  void setResizeMode(KeyboardResizeMode mode) {
    // Configured statically in React Native (AndroidManifest / app.json).
  }

  @override
  Brightness? get style => null;

  @override
  void setStyle(Brightness? value) {
    // Not configurable via the built-in React Native Keyboard API.
  }

  @override
  bool get accessoryVisible => false;

  @override
  void setAccessoryBar(bool visible) {
    // Not available via the built-in React Native Keyboard API.
  }

  @override
  EdgeInsets get scrollPadding => EdgeInsets.zero;

  @override
  void setScroll(bool enabled, {double padding = 0}) {
    // Managed by KeyboardAvoidingView / ScrollView in React Native.
  }

  @override
  VoidCallback onShow(ValueChanged<double> callback) {
    _showListeners.add(callback);
    return () => _showListeners.remove(callback);
  }

  VoidCallback onShowEvent(ValueChanged<ReactNativeKeyboardEvent> callback) {
    _showEventListeners.add(callback);
    return () => _showEventListeners.remove(callback);
  }

  @override
  VoidCallback onHide(VoidCallback callback) {
    _hideListeners.add(callback);
    return () => _hideListeners.remove(callback);
  }

  VoidCallback onHideEvent(ValueChanged<Duration?> callback) {
    _hideEventListeners.add(callback);
    return () => _hideEventListeners.remove(callback);
  }

  @override
  VoidCallback onHeightChange(ValueChanged<double> callback) {
    _heightListeners.add(callback);
    return () => _heightListeners.remove(callback);
  }

  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    for (final remove in _removers) {
      remove();
    }
    _removers.clear();
    _showListeners.clear();
    _hideListeners.clear();
    _heightListeners.clear();
    _showEventListeners.clear();
    _hideEventListeners.clear();
    super.dispose();
  }
}
