import 'dart:async';
import 'dart:js_interop';

import 'package:web/web.dart' as web;

import 'src/capacitor_lifecycle.dart';
import 'src/power.dart';
import 'web_capacitor.dart';

class _Battery implements PowerProvider {
  _Battery(this.manager);
  final web.BatteryManager manager;
  Duration? _time(num seconds) => seconds.isFinite
      ? Duration(milliseconds: (seconds * 1000).round())
      : null;
  PowerStatus _read() => PowerStatus(
    manager.level,
    manager.charging ? 'charging' : 'discharging',
    chargingTime: _time(manager.chargingTime),
    dischargingTime: _time(manager.dischargingTime),
  );
  @override
  Future<PowerStatus> status() async => _read();
  @override
  Stream<PowerStatus> get changes {
    late StreamController<PowerStatus> events;
    final emit = ((web.Event event) => events.add(_read())).toJS;
    events = StreamController<PowerStatus>(
      onListen: () {
        manager.addEventListener('levelchange', emit);
        manager.addEventListener('chargingchange', emit);
      },
      onCancel: () {
        manager.removeEventListener('levelchange', emit);
        manager.removeEventListener('chargingchange', emit);
      },
    );
    return events.stream;
  }
}

Future<CapacitorLifecycle> browserLifecycle() async {
  _Battery? power;
  try {
    power = _Battery(await web.window.navigator.getBattery().toDart);
  } catch (_) {
    // The Battery Status API may be unavailable or denied by the host.
  }
  return CapacitorLifecycle.open(
    app: BrowserCapacitorPlugin.find('App'),
    network: BrowserCapacitorPlugin.find('Network'),
    power: power,
    hidden: web.document.visibilityState == 'hidden',
    online: () => web.window.navigator.onLine,
    url: Uri.tryParse(web.window.location.href),
    pageHide: (callback) {
      final listener = ((web.Event event) => callback()).toJS;
      web.window.addEventListener('pagehide', listener);
      return () => web.window.removeEventListener('pagehide', listener);
    },
  );
}
