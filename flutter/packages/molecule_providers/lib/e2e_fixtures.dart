import 'dart:async';

import 'e2e.dart';
import 'src/e2e_console_guard.dart';
import 'src/e2e_runtime.dart';

export 'src/e2e_console_guard.dart';
export 'src/e2e_expect.dart';

typedef _Map = Map<String, Object?>;

class E2EFixture {
  E2EFixture(this.page, {this.timeout = const Duration(seconds: 5)});
  final E2ETransport page;
  final Duration timeout;
  static const _call =
      'r => globalThis.__molE2E?.version === $runtimeVersion ? globalThis.__molE2E.call(r) : ({__needInstall:true})';
  Future<_Map> run(String fn, List<Object?> args, {Duration? limit}) async {
    final budget = limit ?? timeout;
    final elapsed = Stopwatch()..start();
    final request = {'fn': fn, 'args': args};
    while (true) {
      final reply = await page.evaluate(
        _call,
        arg: request,
        timeout: budget + const Duration(seconds: 2),
      );
      if (reply is! _Map) throw const FormatException('Invalid browser reply');
      if (reply['__needInstall'] == true) {
        await page.evaluate(
          '() => ($installRuntime)()',
          arg: true,
          timeout: const Duration(seconds: 5),
        );
      } else {
        if (reply['strict'] == true)
          throw E2EStrictModeError(
            args.first.toString(),
            reply['count'] as int,
          );
        if (reply['retry'] != true) {
          if (reply['ok'] == false)
            throw StateError('$fn failed. ${reply['error']}');
          return reply;
        }
      }
      if (elapsed.elapsed >= budget)
        throw E2ETimeoutError('$fn timed out. ${reply['error']}');
      if (reply['retry'] == true)
        await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }

  E2ELocator get root => E2ELocator._(this, []);
  E2ELocator locator(String selector) => root.locator(selector);
  E2ELocator role(String name, {String? label}) =>
      root.role(name, label: label);
  E2ELocator text(String text, {bool exact = false}) =>
      root.text(text, exact: exact);
  E2ELocator label(String label) => root.match('label', label);
  E2ELocator testId(String id) => root.step({
    'k': 'testid',
    'attr': 'data-testid',
    'm': {'s': id, 'exact': true},
  });

  Future<String> title() async {
    final info = await run('info', const []);
    return info['title']?.toString() ?? '';
  }

  Future<String> currentUrl() async {
    final info = await run('info', const []);
    return info['url']?.toString() ?? page.url.toString();
  }
}

class E2ELocator {
  E2ELocator._(this.fixture, this.steps);
  final E2EFixture fixture;
  final List<_Map> steps;
  E2ELocator step(_Map data) => E2ELocator._(fixture, [...steps, data]);
  E2ELocator locator(String selector) => step({'k': 'raw', 'sel': selector});
  E2ELocator role(String name, {String? label}) => step({
    'k': 'role',
    'role': name,
    if (label != null) 'name': {'s': label, 'exact': true},
  });
  E2ELocator match(String kind, String text, {bool exact = false}) => step({
    'k': kind,
    'm': {'s': text, 'exact': exact},
  });
  E2ELocator text(String text, {bool exact = false}) =>
      match('text', text, exact: exact);
  E2ELocator nth(int index) => step({'k': 'nth', 'i': index});
  E2ELocator get first => nth(0);
  E2ELocator get last => nth(-1);
  E2ELocator filter(String text) => step({
    'k': 'filter',
    'hasText': {'s': text},
  });
  Future<int> count() async =>
      (await fixture.run('readAll', [steps, 'count']))['value'] as int;
  Future<Object?> read(
    String property, [
    List<Object?> args = const [],
  ]) async => (await fixture.run('read', [steps, property, args]))['value'];
  Future<void> act(String action, [_Map options = const {}]) async {
    await fixture.run('act', [steps, action, options]);
  }

  Future<void> click() => act('click');
  Future<void> fill(String value) => act('fill', {'value': value});
  Future<void> check() => act('check');
  Future<void> uncheck() => act('uncheck');
  Future<void> press(String key) => act('press', {'key': key});
  Future<String> inputValue() async => await read('inputValue') as String;
  Future<String?> textContent() async => await read('textContent') as String?;
  Future<void> waitFor(String state, {Duration? timeout}) async {
    await fixture.run('waitFor', [steps, state], limit: timeout);
  }

  /// Sends a single matcher probe to the in-page `__molE2E` runtime.
  Future<_Map> probe(String matcher, [_Map args = const {}]) =>
      fixture.run('expect', [steps, matcher, args]);
}

/// Close the session even when the test fails. Unexpected browser errors fail
/// the fixture independently of any assertions in the test body.
Future<T> withBrowserPage<T>(
  E2EProvider provider,
  Future<T> Function(E2EFixture) body, {
  E2EConnectOptions options = const E2EConnectOptions(),
  List<String?>? allowConsoleErrors,
}) async {
  final page = await provider.connect(options);
  final guard = ConsoleGuard(allowedPatterns: allowConsoleErrors);
  final subscription = page.events.listen((event) {
    final p = event.payload;
    if (event.name == 'pageerror') {
      guard.recordPageError(p['message']?.toString() ?? '');
    }
    if (event.name == 'console' && p['type'] == 'error') {
      guard.recordConsoleError(
        p['text']?.toString() ?? '',
        url: p['url']?.toString(),
        lineNumber: (p['lineNumber'] as num?)?.toInt(),
      );
    }
  });
  final T result;
  try {
    result = await body(
      E2EFixture(page, timeout: options.timeout ?? const Duration(seconds: 5)),
    );
  } finally {
    try {
      await page.close();
      await Future<void>.delayed(Duration.zero);
    } finally {
      await subscription.cancel();
    }
  }
  guard.assertClean();
  return result;
}
