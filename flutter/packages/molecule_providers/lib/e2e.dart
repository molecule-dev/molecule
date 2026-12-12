/// Dart VM test runner support. Import this library only from test tools.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:molecule_core/molecule_core.dart' show Bond;

const e2eBond = Bond<E2EProvider>('e2e');
typedef E2EViewport = ({int width, int height});
typedef E2EServer = ({
  String command,
  Directory cwd,
  Uri url,
  bool reuseExistingServer,
  Duration timeout,
});

enum E2ENavigation { goto, reload, back, forward }

enum E2EBrowser { chromium, firefox, webkit }

class E2EConnectOptions {
  const E2EConnectOptions({
    this.baseURL,
    this.viewport = (width: 1280, height: 720),
    this.timeout,
    this.navigationTimeout,
  });
  final Uri? baseURL;
  final E2EViewport? viewport;
  final Duration? timeout, navigationTimeout;
}

class E2EEvent {
  const E2EEvent(this.name, this.payload);
  final String name;
  final Map<String, Object?> payload;
}

abstract interface class E2EProvider {
  String get name;
  Future<E2ETransport> connect([E2EConnectOptions options]);
}

abstract interface class E2ETransport {
  Stream<E2EEvent> get events;
  Uri get url;
  Future<Object?> evaluate(String source, {Object? arg, Duration? timeout});
  Future<void> navigate(E2ENavigation kind, {Uri? url, Duration? timeout});
  Future<E2EViewport> viewport(int width, int height);
  Future<void> close();
}

class E2EUnsupportedError extends UnsupportedError {
  E2EUnsupportedError(
    String method,
    String alternative, {
    String bondName = 'this e2e bond',
  }) : super('$method is not supported by $bondName. $alternative');
}

class E2ETimeoutError extends TimeoutException {
  E2ETimeoutError(super.message);
}

class E2EStrictModeError extends StateError {
  E2EStrictModeError(String description, int count)
    : super(
        'Strict mode violation. $description resolved to $count elements. Use a more specific locator.',
      );
}

class E2ERunner {
  E2ERunner({
    Map<String, String>? environment,
    Directory? app,
    bool? sandbox,
    int? processors,
  }) : env = environment ?? Platform.environment,
       app = app ?? Directory.current,
       sandbox = sandbox ?? File('/etc/mol/app-root').existsSync(),
       processors = processors ?? Platform.numberOfProcessors;
  final Map<String, String> env;
  final Directory app;
  final bool sandbox;
  final int processors;
  String? _read(String key) {
    final v = env[key]?.trim();
    return v == null || v.isEmpty ? null : v;
  }

  Directory get browsers {
    final path = _read('PLAYWRIGHT_BROWSERS_PATH');
    return Directory(
      path != null && path != '0'
          ? path
          : '${_read('HOME') ?? _read('USERPROFILE') ?? '.'}/.cache/ms-playwright',
    );
  }

  bool get installed {
    try {
      return browsers.listSync().any(
        (e) => e.path.split(Platform.pathSeparator).last.startsWith('chromium'),
      );
    } on FileSystemException {
      return false;
    }
  }

  String get providerName =>
      _read('MOL_E2E_PROVIDER') ??
      (sandbox && !installed ? 'preview' : 'playwright');
  bool _dev(Directory dir) {
    try {
      final json = jsonDecode(
        File('${dir.path}/package.json').readAsStringSync(),
      );
      return json is Map &&
          json['scripts'] is Map &&
          json['scripts']['dev'] is String &&
          (json['scripts']['dev'] as String).isNotEmpty;
    } on FileSystemException {
      return false;
    } on FormatException {
      return false;
    }
  }

  List<E2EServer> get servers {
    if (sandbox || providerName == 'preview' || _read('APP_BASE') != null)
      return [];
    final flutter =
        File('${app.path}/pubspec.yaml').existsSync() &&
        File('${app.path}/lib/main.dart').existsSync();
    if (!flutter && !_dev(app)) return [];
    final api = Directory('${app.parent.path}/api');
    final port = _read('VITE_PORT') ?? '3000';
    E2EServer server(
      Directory dir,
      String address, [
      String command = 'npm run dev',
    ]) => (
      cwd: dir,
      url: Uri.parse(address),
      command: command,
      reuseExistingServer: true,
      timeout: const Duration(minutes: 2),
    );
    return [
      if (_dev(api) && _read('VITE_API_URL') == null)
        server(api, 'http://localhost:${_read('PORT') ?? 4000}/health'),
      server(
        app,
        'http://localhost:$port',
        flutter ? 'flutter run -d web-server --web-port=$port' : 'npm run dev',
      ),
    ];
  }

  Object get workers => providerName == 'preview'
      ? 1
      : sandbox
      ? (processors >= 2 ? 2 : 1)
      : '50%';
  bool get fullyParallel => providerName != 'preview';
  int get retries => _read('CI') != null && !sandbox ? 2 : 0;
  int get maxFailures => sandbox ? 8 : 0;
  Duration get timeout => Duration(seconds: sandbox ? 30 : 60);
}

class PlaywrightProvider implements E2EProvider {
  PlaywrightProvider({
    required this.bridge,
    this.browser,
    this.headed,
    this.launchOptions = const {},
    Map<String, String>? environment,
  }) : environment = environment ?? Platform.environment;
  final File bridge;
  final Map<String, String> environment;
  final E2EBrowser? browser;
  final bool? headed;
  final Map<String, Object?> launchOptions;
  @override
  String get name => 'playwright';
  Future<String> install({
    E2EBrowser engine = E2EBrowser.chromium,
    List<String> flags = const [],
    Directory? project,
  }) async {
    final result = await Process.run(
      'node',
      [bridge.absolute.path, 'install', engine.name, ...flags],
      workingDirectory: project?.path,
      environment: environment,
    );
    if (result.exitCode != 0)
      throw StateError(
        'MOL_E2E_BROWSER_SETUP_FAILED in ${project?.path ?? Directory.current.path}. ${result.stderr}',
      );
    return result.stdout as String;
  }

  @override
  Future<PlaywrightPage> connect([
    E2EConnectOptions options = const E2EConnectOptions(),
  ]) async {
    final engine =
        browser?.name ?? environment['MOL_E2E_BROWSER'] ?? 'chromium';
    if (!E2EBrowser.values.any((b) => b.name == engine))
      throw ArgumentError.value(engine, 'browser');
    final process = await Process.start('node', [
      bridge.absolute.path,
    ], environment: environment);
    final page = PlaywrightPage._(process);
    try {
      await page._send('connect', {
        'browser': engine,
        'headless': !(headed ?? environment['MOL_E2E_HEADED'] == '1'),
        'launchOptions': launchOptions,
        if (options.baseURL != null) 'baseURL': options.baseURL.toString(),
        'viewport': options.viewport == null
            ? null
            : {
                'width': options.viewport!.width,
                'height': options.viewport!.height,
              },
        if (options.timeout != null) 'timeout': options.timeout!.inMilliseconds,
        if (options.navigationTimeout != null)
          'navigationTimeout': options.navigationTimeout!.inMilliseconds,
      });
      return page;
    } catch (_) {
      await page.close();
      rethrow;
    }
  }
}

class PlaywrightPage implements E2ETransport {
  PlaywrightPage._(this._process) {
    _process.stderr.transform(utf8.decoder).listen(_stderr.write);
    _process.stdout
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .listen(_receive, onDone: _end, onError: _fail);
  }
  final Process _process;
  final _stderr = StringBuffer();
  final _events = StreamController<E2EEvent>.broadcast();
  final _pending = <int, Completer<Object?>>{};
  int _serial = 0;
  bool _closed = false;
  Uri _url = Uri.parse('about:blank');
  @override
  Stream<E2EEvent> get events => _events.stream;
  @override
  Uri get url => _url;
  void _receive(String line) {
    try {
      final data = jsonDecode(line) as Map<String, dynamic>;
      if (data['url'] != null) _url = Uri.parse(data['url'] as String);
      if (data['event'] != null) {
        _events.add(
          E2EEvent(
            data['event'] as String,
            data['payload'] as Map<String, Object?>,
          ),
        );
        return;
      }
      final pending = _pending.remove(data['id']);
      if (pending == null) return;
      final message = data['error'] as String?;
      if (message == null) {
        pending.complete(data['value']);
      } else {
        pending.completeError(
          data['name'] == 'TimeoutError'
              ? E2ETimeoutError(message)
              : StateError(message),
        );
      }
    } catch (e) {
      _fail(e);
    }
  }

  void _fail(Object error) {
    for (final c in _pending.values) {
      c.completeError(error);
    }
    _pending.clear();
  }

  void _end() {
    _closed = true;
    _fail(StateError('Playwright exited. $_stderr'));
    _events.close();
  }

  Future<Object?> _send(String method, [Map<String, Object?> args = const {}]) {
    if (_closed) throw StateError('Browser closed');
    final id = ++_serial;
    final line = jsonEncode({'id': id, 'method': method, ...args});
    final result = Completer<Object?>();
    _pending[id] = result;
    _process.stdin.writeln(line);
    return result.future;
  }

  @override
  Future<Object?> evaluate(String source, {Object? arg, Duration? timeout}) =>
      _send('evaluate', {
        'source': source,
        'arg': arg,
        'timeout': timeout?.inMilliseconds,
      });
  @override
  Future<void> navigate(
    E2ENavigation kind, {
    Uri? url,
    Duration? timeout,
  }) async {
    await _send('navigate', {
      'kind': kind.name,
      'url': url?.toString(),
      'timeout': timeout?.inMilliseconds,
    });
  }

  @override
  Future<E2EViewport> viewport(int width, int height) async {
    final actual =
        await _send('viewport', {'width': width, 'height': height}) as Map;
    return (width: actual['width'] as int, height: actual['height'] as int);
  }

  Future<void> click(String selector) async {
    await _send('click', {'selector': selector});
  }

  Future<void> fill(String selector, String text) async {
    await _send('fill', {'selector': selector, 'text': text});
  }

  Future<void>? _closing;
  @override
  Future<void> close() => _closing ??= _shutdown();
  Future<void> _shutdown() async {
    if (_closed) return;
    try {
      await _send('close').timeout(const Duration(seconds: 10));
    } finally {
      _closed = true;
      await _process.stdin.close();
      await _process.exitCode.timeout(
        const Duration(seconds: 5),
        onTimeout: () {
          _process.kill();
          return -1;
        },
      );
    }
  }
}
