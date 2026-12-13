import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart' show VoidCallback;
import 'package:http/http.dart' as http;
import 'package:web/web.dart' as web;

import 'src/release_notes_builder.dart';
import 'src/version.dart';

export 'src/release_notes_builder.dart' show UpdateSummary;
export 'src/version.dart';

/// Reads the running build's raw `<meta name="molecule-build-time">` string.
String? getRunningBuildTimeIso() {
  final content = web.document
      .querySelector('meta[name="$buildTimeMetaName"]')
      ?.getAttribute('content')
      ?.trim();
  return content == null || content.isEmpty ? null : content;
}

/// Reads the running build's commit timestamp from `<meta name="molecule-build-time">`.
DateTime? getRunningBuildTime() =>
    DateTime.tryParse(getRunningBuildTimeIso() ?? '');

/// Fetches `release-notes.json` and summarizes changes newer than the running
/// page's `<meta name="molecule-build-time">` stamp.
Future<UpdateSummary?> getWebUpdateSummary({
  Uri? url,
  http.Client? client,
}) async {
  final since = getRunningBuildTimeIso();
  if (since == null) return null;
  final notes = await fetchReleaseNotes(url: url, client: client);
  if (notes == null) return null;
  return buildUpdateSummary(notes, since);
}

/// Owns listeners for one registration. Disposal leaves the worker installed.
class WebUpdateWorker implements UpdateWorker {
  final _changes = StreamController<bool>.broadcast();
  final _remove = <void Function()>[];
  web.ServiceWorkerRegistration? _registration;
  web.ServiceWorkerRegistration? get registration => _registration;
  web.ServiceWorker? getWaiting() => _registration?.waiting;
  @override
  Stream<bool> get changes => _changes.stream;
  bool get supported => web.window.navigator.has('serviceWorker');
  @override
  bool get waiting => _registration?.waiting != null;
  bool get isWaiting => waiting;
  bool _hadController = false;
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
    Duration interval = defaultVersionCheckInterval,
    void Function(Object)? onError,
  }) async {
    if (!supported) return false;
    if (_changes.isClosed) throw StateError('Worker disposed');
    if (interval <= Duration.zero) throw ArgumentError.value(interval);
    final generation = ++_generation;
    final container = web.window.navigator.serviceWorker;
    _hadController = container.controller != null;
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
            waiting) {
          _changes.add(true);
        }
      });
    }

    _listen(registration, 'updatefound', observe);
    _listen(container, 'controllerchange', () {
      // Only a transition FROM an existing controller is an update activation;
      // first-visit clientsClaim() sets the initial controller without reload.
      if (!_hadController) {
        _hadController = true;
        return;
      }
      _changes.add(false);
    });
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
    if (supported) {
      web.window.navigator.serviceWorker.controller?.postMessage(
        message.jsify(),
      );
    }
  }

  /// Sends `SKIP_WAITING` to the waiting worker and listens to its `statechange`
  /// as an activation fallback alongside `controllerchange`.
  @override
  void activate() {
    final waitingWorker = _registration?.waiting;
    if (waitingWorker == null) return;
    _listen(waitingWorker, 'statechange', () {
      if (waitingWorker.state == 'activated') {
        _changes.add(false);
      }
    });
    waitingWorker.postMessage({'type': 'SKIP_WAITING'}.jsify());
  }

  void skipWaiting() => activate();

  void dispose() {
    _generation++;
    _detach();
    _changes.close();
  }
}

/// Creates a browser-backed [VersionChecker] wired to [WebUpdateWorker] and
/// `window.location.reload()`, matching `@molecule/app-version`'s
/// `createWebVersionProvider()`.
VersionChecker createWebVersionProvider({
  VersionInfo? initial,
  WebUpdateWorker? worker,
  Uri? url,
  http.Client? client,
  VoidCallback? reload,
}) {
  final effectiveWorker = worker ?? WebUpdateWorker();
  return VersionChecker(
    initial: initial ?? VersionInfo(buildTime: getRunningBuildTimeIso()),
    worker: effectiveWorker,
    url: url,
    client: client,
    reload: reload ?? () => web.window.location.reload(),
  );
}
