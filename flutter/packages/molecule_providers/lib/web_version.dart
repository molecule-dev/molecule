import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

import 'src/version.dart';

DateTime? getRunningBuildTime() => DateTime.tryParse(
  web.document
          .querySelector('meta[name="molecule-build-time"]')
          ?.getAttribute('content') ??
      '',
);

/// Owns listeners for one registration. Disposal leaves the worker installed.
class WebUpdateWorker implements UpdateWorker {
  final _changes = StreamController<bool>.broadcast();
  final _remove = <void Function()>[];
  web.ServiceWorkerRegistration? _registration;
  web.ServiceWorkerRegistration? get registration => _registration;
  Stream<bool> get changes => _changes.stream;
  bool get supported => web.window.navigator.has('serviceWorker');
  bool get waiting => _registration?.waiting != null;
  Timer? _timer;
  int _generation = 0;
  void _listen(web.EventTarget target, String name, void Function() callback) {
    final listener = ((web.Event _) => callback()).toJS;
    target.addEventListener(name, listener);
    _remove.add(() => target.removeEventListener(name, listener));
  }

  void _detach() {
    _timer?.cancel();
    for (final remove in _remove) {
      remove();
    }
    _remove.clear();
    _registration = null;
  }

  Future<bool> register({
    String scriptUrl = '/service-worker.js',
    Duration interval = const Duration(minutes: 5),
    void Function(Object)? onError,
  }) async {
    if (!supported) return false;
    if (_changes.isClosed) throw StateError('Worker disposed');
    if (interval <= Duration.zero) throw ArgumentError.value(interval);
    final generation = ++_generation;
    final container = web.window.navigator.serviceWorker;
    final registration = await container.register(scriptUrl.toJS).toDart;
    if (generation != _generation) return false;
    _detach();
    _registration = registration;
    void observe() {
      final worker = registration.installing;
      if (worker == null) return;
      _listen(worker, 'statechange', () {
        if (worker.state == 'installed' &&
            container.controller != null &&
            waiting)
          _changes.add(true);
      });
    }

    _listen(registration, 'updatefound', observe);
    _listen(container, 'controllerchange', () => _changes.add(false));
    _listen(web.window, 'focus', () => postMessage({'type': 'WINDOW_FOCUSED'}));
    observe();
    if (waiting) _changes.add(true);
    _timer = Timer.periodic(interval, (_) async {
      try {
        await update();
      } catch (e) {
        onError?.call(e);
      }
    });
    return true;
  }

  Future<void> update() async {
    await _registration?.update().toDart;
  }

  Future<bool> unregister() async {
    final registration = _registration;
    if (registration == null) return false;
    final result = (await registration.unregister().toDart).toDart;
    if (result && registration == _registration) {
      _generation++;
      _detach();
    }
    return result;
  }

  void postMessage(Object message) {
    if (supported)
      web.window.navigator.serviceWorker.controller?.postMessage(
        message.jsify(),
      );
  }

  void activate() =>
      _registration?.waiting?.postMessage({'type': 'SKIP_WAITING'}.jsify());
  void dispose() {
    _generation++;
    _detach();
    _changes.close();
  }
}
