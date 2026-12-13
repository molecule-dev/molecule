import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart' show EdgeInsets;
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _FakeRnKeyboard implements ReactNativeKeyboardBridge {
  int dismissCalls = 0;
  @override
  double screenHeight = 844;
  final listeners =
      <String, Set<void Function(Map<String, Object?> payload)>>{};

  @override
  void dismiss() {
    dismissCalls++;
  }

  @override
  VoidCallback addListener(
    String event,
    void Function(Map<String, Object?> payload) listener,
  ) {
    listeners.putIfAbsent(event, () => {}).add(listener);
    return () => listeners[event]?.remove(listener);
  }

  void emit(String event, Map<String, Object?> payload) {
    for (final fn in (listeners[event] ?? {}).toList()) {
      fn(payload);
    }
  }
}

void main() {
  tearDown(reset);

  test('ReactNativeKeyboard tracks show/hide events, computes screenHeight, handles toggle/dismiss, and cleans up on dispose', () async {
    final bridge = _FakeRnKeyboard();
    final kb = ReactNativeKeyboard(bridge);
    bond(keyboardBond, kb);

    expect(kb.capabilities.supported, isTrue);
    expect(kb.capabilities.canShowHide, isFalse);
    expect(kb.capabilities.canSetResizeMode, isFalse);
    expect(kb.capabilities.canSetStyle, isFalse);
    expect(kb.capabilities.canControlAccessoryBar, isFalse);
    expect(kb.capabilities.canControlScroll, isFalse);
    expect(kb.state, (isVisible: false, height: 0.0, screenHeight: 844.0));

    // show and toggle when hidden are no-ops; hide calls dismiss
    await kb.show();
    await kb.toggle();
    expect(bridge.dismissCalls, 0);
    await kb.hide();
    expect(bridge.dismissCalls, 1);

    // No-op configuration setters stay inert
    kb.setResizeMode(KeyboardResizeMode.body);
    kb.setStyle(Brightness.dark);
    kb.setAccessoryBar(true);
    kb.setScroll(true, padding: 12);
    expect(kb.resizeMode, KeyboardResizeMode.native);
    expect(kb.style, isNull);
    expect(kb.accessoryVisible, isFalse);
    expect(kb.scrollPadding, EdgeInsets.zero);

    final shown = <double>[];
    final showEvents = <ReactNativeKeyboardEvent>[];
    var hiddenCount = 0;
    final hideDurations = <Duration?>[];
    final heights = <double>[];
    var notifyCount = 0;

    kb.addListener(() => notifyCount++);
    final unsubShow = kb.onShow(shown.add);
    final unsubShowEvent = kb.onShowEvent(showEvents.add);
    final unsubHide = kb.onHide(() => hiddenCount++);
    final unsubHideEvent = kb.onHideEvent(hideDurations.add);
    final unsubHeight = kb.onHeightChange(heights.add);

    bridge.emit('keyboardDidShow', {
      'endCoordinates': {'height': 320},
      'duration': 250,
    });
    expect(kb.state, (isVisible: true, height: 320.0, screenHeight: 524.0));
    expect(shown, [320.0]);
    expect(
      showEvents.single.animationDuration,
      const Duration(milliseconds: 250),
    );
    expect(heights, [320.0]);

    // toggle when visible calls dismiss
    await kb.toggle();
    expect(bridge.dismissCalls, 2);

    bridge.emit('keyboardDidHide', {'duration': 200});
    expect(kb.state, (isVisible: false, height: 0.0, screenHeight: 844.0));
    expect(hiddenCount, 1);
    expect(hideDurations, [const Duration(milliseconds: 200)]);
    expect(heights, [320.0, 0.0]);
    expect(notifyCount, 2);

    unsubShow();
    unsubShowEvent();
    unsubHide();
    unsubHideEvent();
    unsubHeight();

    kb.dispose();
    expect(bridge.listeners['keyboardDidShow'], isEmpty);
    expect(bridge.listeners['keyboardDidHide'], isEmpty);
  });
}
