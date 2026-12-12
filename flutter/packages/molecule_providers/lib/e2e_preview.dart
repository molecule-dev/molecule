import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'e2e.dart';
import 'src/preview_console_log.dart';

export 'src/preview_bridges.dart';
export 'src/preview_console_log.dart';

typedef _Map = Map<String, Object?>;

class PreviewProvider implements E2EProvider {
  PreviewProvider({
    required this.port,
    required this.token,
    this.pageId,
    this.connectTimeout = const Duration(seconds: 10),
    this.logWriter,
  }) {
    if (port < 1 || port > 65535) throw ArgumentError('Invalid preview port');
    if (token.isEmpty) throw ArgumentError('Missing preview token');
  }
  final int port;
  final String token;
  final String? pageId;
  final Duration connectTimeout;
  final PreviewConsoleLogWriter? logWriter;
  @override
  String get name => 'preview';
  @override
  Future<PreviewPage> connect([
    E2EConnectOptions options = const E2EConnectOptions(),
  ]) async {
    final uri = Uri(
      scheme: 'ws',
      host: '127.0.0.1',
      port: port,
      path: '/__mol/e2e',
      queryParameters: {'role': 'driver', 'token': token},
    );
    final socket = await WebSocket.connect(uri.toString())
        .timeout(connectTimeout);
    final page = PreviewPage._(socket, options, logWriter: logWriter);
    try {
      final pages = await page.listPages();
      page._current ??= selectPreviewPage(pages, preferred: pageId);
      await page._wait(() => page._current != null, connectTimeout);
      return page;
    } catch (_) {
      await page.close();
      rethrow;
    }
  }
}

String? selectPreviewPage(List<_Map> pages, {String? preferred}) {
  if (preferred != null && pages.any((p) => p['id'] == preferred))
    return preferred;
  final visible = pages.where((p) => p['hidden'] != true).toList();
  final pool = visible.isEmpty ? [...pages] : visible;
  pool.sort(
    (a, b) =>
        ((b['lastSeen'] ?? 0) as num).compareTo((a['lastSeen'] ?? 0) as num),
  );
  return pool.firstOrNull?['id'] as String?;
}

class PreviewPage implements E2ETransport {
  PreviewPage._(this.socket, this.options, {this.logWriter}) {
    socket.listen(_receive, onDone: _end, onError: (Object error) => _end());
  }
  final WebSocket socket;
  final E2EConnectOptions options;
  final PreviewConsoleLogWriter? logWriter;
  final _pending = <String, Completer<_Map>>{};
  final _pages = <String, _Map>{};
  final _events = StreamController<E2EEvent>.broadcast();
  Completer<void> _change = Completer();
  bool _closed = false;
  int _id = 0, _navigation = 0;
  String? _current;
  @override
  Uri get url =>
      Uri.parse(_pages[_current]?['href'] as String? ?? 'about:blank');
  @override
  Stream<E2EEvent> get events => _events.stream;
  void _signal() {
    _change.complete();
    _change = Completer();
  }

  void _end() {
    if (_closed) return;
    _closed = true;
    for (final item in _pending.values) {
      if (!item.isCompleted) item.completeError(StateError('Preview closed'));
    }
    _pending.clear();
    _events.add(E2EEvent('close', {}));
    _events.close();
    _signal();
  }

  Future<void> _wait(bool Function() check, Duration limit) async {
    final elapsed = Stopwatch()..start();
    while (!check()) {
      if (_closed) throw StateError('Preview closed');
      final remaining = limit - elapsed.elapsed;
      if (remaining <= Duration.zero)
        throw E2ETimeoutError('Preview did not respond');
      await _change.future.timeout(
        remaining,
        onTimeout: () => throw E2ETimeoutError('Preview did not respond'),
      );
    }
  }

  void _receive(dynamic frame) {
    final message = jsonDecode(frame as String) as _Map;
    final id = message['pageId'] as String?;
    final pending = _pending.remove(message['id']);
    if (pending != null) {
      if (message['href'] != null) _pages[id]?['href'] = message['href'];
      pending.complete(message);
      return;
    }
    if (id == null) return;
    switch (message['event']) {
      case 'page-hello':
        _pages[id] = {...message, 'id': id};
        _current ??= id;
        if (id == _current) _navigation++;
      case 'page-closed':
        _pages.remove(id);
        if (_current == id) _current = null;
      case 'navigated':
        _pages[id]?['href'] = message['href'];
        if (id == _current) _navigation++;
      case 'visibility':
        _pages[id]?['hidden'] = message['hidden'];
      case 'console' || 'pageerror':
        logWriter?.write(message);
        if (id == _current)
          _events.add(E2EEvent(message['event'] as String, message));
    }
    _signal();
  }

  Future<_Map> _request(String op, _Map data, Duration timeout) async {
    if (_closed) throw StateError('Preview closed');
    final id = '${DateTime.now().microsecondsSinceEpoch}-${++_id}';
    final pending = Completer<_Map>();
    _pending[id] = pending;
    try {
      socket.add(jsonEncode({'id': id, 'op': op, ...data}));
      return await pending.future.timeout(
        timeout,
        onTimeout: () => throw E2ETimeoutError('Preview $op timed out'),
      );
    } finally {
      _pending.remove(id);
    }
  }

  Future<List<_Map>> listPages() async {
    final reply = await _request('list', {}, const Duration(seconds: 5));
    final pages = (reply['value'] as List).cast<_Map>();
    for (final page in pages) {
      _pages[page['id'] as String] = page;
    }
    return pages;
  }

  Future<_Map> _command(_Map command, Duration timeout) async {
    if (_current == null) _current = selectPreviewPage(await listPages());
    await _wait(() => _current != null, timeout);
    final result = await _request('cmd', {
      'pageId': _current,
      'cmd': command,
    }, timeout);
    if (result['ok'] == false && result['pageClosed'] != true)
      throw StateError(result['error']?.toString() ?? 'Preview command failed');
    return result;
  }

  @override
  Future<Object?> evaluate(
    String source, {
    Object? arg,
    Duration? timeout,
  }) async {
    final reply = await _command({
      'op': 'evaluate',
      'source': source,
      'arg': arg,
    }, timeout ?? options.timeout ?? const Duration(seconds: 12));
    if (reply['pageClosed'] == true) return {'ok': true, 'navigated': true};
    return reply['value'];
  }

  @override
  Future<void> navigate(
    E2ENavigation kind, {
    Uri? url,
    Duration? timeout,
  }) async {
    final budget =
        timeout ?? options.navigationTimeout ?? const Duration(seconds: 15);
    final previous = _navigation;
    final history = kind == E2ENavigation.back || kind == E2ENavigation.forward;
    final target = url == null
        ? null
        : (options.baseURL ?? this.url).resolveUri(url);
    await _command({
      'op': history ? 'history' : kind.name,
      if (history) 'delta': kind == E2ENavigation.back ? -1 : 1,
      if (target != null) 'url': target.toString(),
    }, budget);
    try {
      await _wait(
        () => _navigation > previous && _current != null,
        history && budget.inMilliseconds > 1500
            ? const Duration(milliseconds: 1500)
            : budget,
      );
    } on E2ETimeoutError {
      if (!history) rethrow;
    }
    final elapsed = Stopwatch()..start();
    while (await evaluate('() => document.readyState', timeout: budget) ==
        'loading') {
      if (elapsed.elapsed >= budget)
        throw E2ETimeoutError('Document loading timed out');
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }

  @override
  Future<E2EViewport> viewport(int width, int height) async {
    final reply = await _command({
      'op': 'viewport',
      'width': width,
      'height': height,
    }, const Duration(seconds: 8));
    final data = reply['value'] as _Map;
    return (width: data['width'] as int, height: data['height'] as int);
  }

  @override
  Future<void> close() async {
    if (_closed) return;
    await socket.close();
    _end();
  }
}
