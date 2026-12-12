import 'dart:ui' show FlutterView;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:molecule_core/molecule_core.dart';

const keyboardBond = Bond<KeyboardProvider>('keyboard');

enum KeyboardResizeMode { native, body, ionic, none }

typedef KeyboardState = ({bool isVisible, double height, double screenHeight});
typedef KeyboardCapabilities = ({
  bool supported,
  bool canShowHide,
  bool canSetResizeMode,
  bool canSetStyle,
  bool canControlAccessoryBar,
  bool canControlScroll,
});

abstract interface class KeyboardProvider implements Listenable {
  KeyboardState get state;
  KeyboardCapabilities get capabilities;
  Future<void> show();
  Future<void> hide();
  Future<void> toggle();
  KeyboardResizeMode get resizeMode;
  void setResizeMode(KeyboardResizeMode mode);
  Brightness? get style;
  void setStyle(Brightness? value);
  bool get accessoryVisible;
  void setAccessoryBar(bool visible);
  EdgeInsets get scrollPadding;
  void setScroll(bool enabled, {double padding});
  VoidCallback onShow(ValueChanged<double> callback);
  VoidCallback onHide(VoidCallback callback);
  VoidCallback onHeightChange(ValueChanged<double> callback);
}

class NativeKeyboard extends ChangeNotifier
    with WidgetsBindingObserver
    implements KeyboardProvider {
  NativeKeyboard(this.view, {this.focusDriven = false}) {
    _previous = state;
    WidgetsBinding.instance.addObserver(this);
  }

  /// Use focus-driven behavior when an embedded host owns text input.
  final bool focusDriven;
  final FlutterView view;
  late KeyboardState _previous;
  @override
  KeyboardState get state => (
    isVisible: view.viewInsets.bottom > 0,
    height: view.viewInsets.bottom / view.devicePixelRatio,
    screenHeight:
        (view.physicalSize.height - (focusDriven ? view.viewInsets.bottom : 0))
            .clamp(0, double.infinity) /
        view.devicePixelRatio,
  );
  @override
  KeyboardCapabilities get capabilities => (
    supported: true,
    canShowHide: !kIsWeb && !focusDriven,
    canSetResizeMode: true,
    canSetStyle: !kIsWeb && defaultTargetPlatform == TargetPlatform.iOS,
    canControlAccessoryBar: true,
    canControlScroll: true,
  );
  @override
  Future<void> show() async {
    if (focusDriven) {
      final focus = FocusManager.instance.primaryFocus;
      if (focus == null || focus is FocusScopeNode)
        throw StateError('Focus an editable field to show the keyboard');
    }
    await SystemChannels.textInput.invokeMethod<void>('TextInput.show');
  }

  @override
  Future<void> hide() =>
      SystemChannels.textInput.invokeMethod<void>('TextInput.hide');
  @override
  Future<void> toggle() async {
    if (state.isVisible) {
      await hide();
    } else if (!focusDriven) {
      await show();
    }
  }

  @override
  KeyboardResizeMode get resizeMode => _resize;
  KeyboardResizeMode _resize = KeyboardResizeMode.native;
  @override
  void setResizeMode(KeyboardResizeMode mode) {
    _resize = mode;
    notifyListeners();
  }

  @override
  Brightness? get style => _style;
  Brightness? _style;
  @override
  void setStyle(Brightness? value) {
    _style = value;
    notifyListeners();
  }

  @override
  bool get accessoryVisible => _accessory;
  bool _accessory = true;
  @override
  void setAccessoryBar(bool visible) {
    _accessory = visible;
    notifyListeners();
  }

  @override
  EdgeInsets get scrollPadding => _padding;
  EdgeInsets _padding = EdgeInsets.zero;
  @override
  void setScroll(bool enabled, {double padding = 0}) {
    _padding = enabled ? EdgeInsets.all(padding) : EdgeInsets.zero;
    notifyListeners();
  }

  @override
  void didChangeMetrics() {
    final next = state;
    if (next == _previous) return;
    _previous = next;
    notifyListeners();
  }

  VoidCallback _watch(void Function(KeyboardState, KeyboardState) callback) {
    var last = state;
    void check() {
      final before = last;
      last = state;
      if (before.height != last.height) callback(before, last);
    }

    addListener(check);
    return () => removeListener(check);
  }

  @override
  VoidCallback onShow(ValueChanged<double> callback) => _watch((a, b) {
    if (!a.isVisible && b.isVisible) callback(b.height);
  });
  @override
  VoidCallback onHide(VoidCallback callback) => _watch((a, b) {
    if (a.isVisible && !b.isVisible) callback();
  });
  @override
  VoidCallback onHeightChange(ValueChanged<double> callback) =>
      _watch((_, b) => callback(b.height));
  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }
}

/// Use in a view that does not already consume keyboard insets. The
/// accessory is app-owned. Style and scroll padding are passed to fields.
class KeyboardAware extends StatelessWidget {
  const KeyboardAware({
    super.key,
    required this.keyboard,
    required this.builder,
    this.accessory,
    this.dismissOutside = true,
  });
  final KeyboardProvider keyboard;
  final Widget Function(BuildContext, KeyboardProvider) builder;
  final Widget? accessory;
  final bool dismissOutside;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: keyboard,
    builder: (context, _) {
      final state = keyboard.state;
      return GestureDetector(
        behavior: HitTestBehavior.translucent,
        onTap: dismissOutside
            ? () => FocusManager.instance.primaryFocus?.unfocus()
            : null,
        child: Padding(
          padding: EdgeInsets.only(
            bottom: keyboard.resizeMode == KeyboardResizeMode.none
                ? 0
                : state.height,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(child: builder(context, keyboard)),
              if (state.isVisible &&
                  keyboard.accessoryVisible &&
                  accessory != null)
                accessory!,
            ],
          ),
        ),
      );
    },
  );
}
