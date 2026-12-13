import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _FakeRnStatusBar implements ReactNativeStatusBarBridge {
  _FakeRnStatusBar({this.platform = 'android', this.currentHeight = 24});

  @override
  String platform;
  @override
  double? currentHeight;
  bool failCalls = false;
  final calls = <List<Object>>[];

  void _record(String method, List<Object> args) {
    if (failCalls) throw StateError('bridge unavailable');
    calls.add([method, ...args]);
  }

  @override
  void setBackgroundColor(String color, {bool animated = true}) =>
      _record('setBackgroundColor', [color, animated]);

  @override
  void setBarStyle(String style, {bool animated = true}) =>
      _record('setBarStyle', [style, animated]);

  @override
  void setHidden(bool hidden, {String animation = 'none'}) =>
      _record('setHidden', [hidden, animation]);

  @override
  void setTranslucent(bool translucent) =>
      _record('setTranslucent', [translucent]);
}

void main() {
  tearDown(reset);

  test('ReactNativeStatusBar applies platform-gated initial config, configures style/color/visibility/overlay, and reports platform capabilities', () async {
    // Android applies both initialStyle and initialBackground
    final androidBridge = _FakeRnStatusBar(
      platform: 'android',
      currentHeight: 32,
    );
    final androidBar = ReactNativeStatusBar(
      androidBridge,
      config: const ReactNativeStatusBarConfig(
        animated: true,
        initialStyle: Brightness.light,
        initialBackground: Color(0xFF112233),
      ),
    );
    bond(statusBarBond, androidBar);

    expect(androidBridge.calls, [
      ['setBarStyle', 'light-content', true],
      ['setBackgroundColor', '#112233', true],
    ]);
    expect(androidBar.capabilities, (
      supported: true,
      canSetBackgroundColor: true,
      canSetStyle: true,
      canSetVisibility: true,
      canSetOverlay: true,
      supportsAnimation: true,
    ));
    expect(androidBar.state.height, 32);
    expect(androidBar.state.style, Brightness.light);
    expect(androidBar.state.background, const Color(0xFF112233));

    androidBridge.calls.clear();
    await androidBar.configure(
      background: const Color(0xFF445566),
      style: Brightness.dark,
      visible: false,
      overlay: true,
      animation: BarAnimation.slide,
    );
    expect(androidBridge.calls, [
      ['setBackgroundColor', '#445566', true],
      ['setBarStyle', 'dark-content', true],
      ['setHidden', true, 'slide'],
      ['setTranslucent', true],
    ]);
    expect(androidBar.state.visible, isFalse);
    expect(androidBar.state.overlay, isTrue);

    await androidBar.show();
    expect(androidBridge.calls.last, ['setHidden', false, 'none']);
    await androidBar.resetStyle();
    expect(androidBridge.calls.last, ['setBarStyle', 'default', true]);

    // StatusBarActions preset & matchColor work seamlessly
    await androidBar.matchColor(const Color(0xFFFFFFFF));
    expect(androidBar.state.style, Brightness.dark);

    // iOS applies initialStyle but skips Android-only initialBackground, reports accurate caps
    final iosBridge = _FakeRnStatusBar(platform: 'ios', currentHeight: null);
    final iosBar = ReactNativeStatusBar(
      iosBridge,
      config: const ReactNativeStatusBarConfig(
        animated: false,
        initialStyle: Brightness.dark,
        initialBackground: Color(0xFFABCDEF),
      ),
    );
    expect(iosBridge.calls, [
      ['setBarStyle', 'dark-content', false],
    ]);
    expect(iosBar.capabilities.canSetBackgroundColor, isFalse);
    expect(iosBar.capabilities.canSetOverlay, isFalse);
    expect(iosBar.capabilities.canSetStyle, isTrue);
    expect(iosBar.capabilities.supportsAnimation, isTrue);
    expect(iosBar.state.height, 0);

    // Initial bridge failure is safely swallowed while preserving snapshot state
    final brokenBridge = _FakeRnStatusBar()..failCalls = true;
    final resilient = ReactNativeStatusBar(
      brokenBridge,
      config: const ReactNativeStatusBarConfig(
        initialStyle: Brightness.light,
        initialBackground: Color(0xFF102030),
      ),
    );
    expect(resilient.state.style, Brightness.light);
    expect(resilient.state.background, const Color(0xFF102030));
  });
}
