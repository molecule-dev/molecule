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
}
