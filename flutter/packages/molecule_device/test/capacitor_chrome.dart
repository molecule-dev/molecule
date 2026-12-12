import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/src/capacitor.dart';
import 'package:molecule_device/src/haptics.dart';
import 'package:molecule_device/web_capacitor.dart';

void main() {
  test('Capacitor bridge resolves a host plugin, awaits JavaScript promises and decodes returned objects', () async {
    expect(globalContext.has('Capacitor'), isFalse);
    final calls = <Object?>[];
    final proxy = JSObject();
    proxy['impact'] = ((JSObject options) {
      calls.add(options.dartify());
      return Future<JSAny?>.value(null).toJS;
    }).toJS;
    proxy['get'] = (() => Future<JSAny?>.value(
      {'count': 12}.jsify(),
    ).toJS).toJS;
    final plugins = JSObject()
      ..['Haptics'] = proxy
      ..['Badge'] = proxy;
    globalContext['Capacitor'] = JSObject()..['Plugins'] = plugins;
    addTearDown(() => globalContext.delete('Capacitor'.toJS));
    expect(BrowserCapacitorPlugin.find('missing'), isNull);
    await browserHaptics().impact(ImpactStyle.rigid);
    expect(calls, [
      {'style': 'HEAVY'},
    ]);
    expect(await browserBadge().get(), 12);
    final bad = JSObject()
      ..['hide'] = (() => Future<JSAny?>.error(
        StateError('plugin failed'),
      ).toJS).toJS;
    final splash = CapacitorSplash(BrowserCapacitorPlugin(bad));
    addTearDown(splash.dispose);
    await expectLater(splash.hide(), throwsA(anything));
    expect(splash.animating, isFalse);
    expect(splash.visible, isFalse);
  });

  test('Capacitor keyboard receives JavaScript height changes and removes asynchronous listeners', () async {
    final handlers = <String, JSFunction>{};
    final proxy = JSObject();
    proxy['addListener'] = ((JSString event, JSFunction callback) {
      handlers[event.toDart] = callback;
      final handle = JSObject()
        ..['remove'] = (() {
          handlers.remove(event.toDart);
          return Future<JSAny?>.value(null).toJS;
        }).toJS;
      return Future.value(handle).toJS;
    }).toJS;
    final kb = await CapacitorKeyboard.open(
      BrowserCapacitorPlugin(proxy),
      platform: 'ios',
      screenHeight: () => 640,
    );
    final heights = <double>[];
    kb.onHeightChange(heights.add);
    handlers['keyboardWillShow']!.callAsFunction(
      null,
      {'keyboardHeight': 214}.jsify(),
    );
    expect(kb.state.height, 214);
    handlers['keyboardWillHide']!.callAsFunction(null);
    expect(heights, [214, 0]);
    await kb.close();
    expect(handlers, isEmpty);
  });
}
