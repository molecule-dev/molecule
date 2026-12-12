import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/e2e.dart';
import 'package:molecule_providers/e2e_fixtures.dart';

class Session implements E2EProvider, E2ETransport {
  final controller = StreamController<E2EEvent>.broadcast();
  @override
  String get name => 'fixture';
  @override
  Future<E2ETransport> connect([
    E2EConnectOptions options = const E2EConnectOptions(),
  ]) async => this;
  @override
  Stream<E2EEvent> get events => controller.stream;
  @override
  Uri get url => Uri.parse('about:blank');
  @override
  Future<void> close() => controller.close();
  @override
  Future<E2EViewport> viewport(int width, int height) async =>
      (width: width, height: height);
  @override
  Future<void> navigate(E2ENavigation kind, {Uri? url, Duration? timeout}) =>
      throw UnsupportedError('No page');
  int attempts = 0;
  @override
  Future<Object?> evaluate(
    String source, {
    Object? arg,
    Duration? timeout,
  }) async {
    final request = arg as Map;
    expect(request['fn'], 'act');
    expect(request['args'], [
      [
        {
          'k': 'role',
          'role': 'button',
          'name': {'s': 'Save', 'exact': true},
        },
        {'k': 'nth', 'i': 0},
      ],
      'click',
      {},
    ]);
    return ++attempts == 1 ? {'retry': true} : {'ok': true};
  }
}

void main() {
  test('Shared fixtures preserve locator chains, retry transient reads and close after success', () async {
    final session = Session();
    await withBrowserPage(session, (f) async {
      session.controller.add(
        E2EEvent('console', {'type': 'log', 'text': 'status'}),
      );
      await f.role('button', label: 'Save').first.click();
    });
    expect(session.attempts, 2);
    expect(session.controller.isClosed, isTrue);
  });
  test('Shared fixtures fail on console and page errors and close on assertion failure', () async {
    final session = Session();
    await expectLater(
      withBrowserPage(session, (f) async {
        session.controller.add(
          E2EEvent('console', {'type': 'error', 'text': 'broken'}),
        );
        session.controller.add(E2EEvent('pageerror', {'message': 'unhandled'}));
      }),
      throwsA(
        isA<StateError>().having(
          (e) => e.message,
          'errors',
          allOf(contains('broken'), contains('unhandled')),
        ),
      ),
    );
    expect(session.controller.isClosed, isTrue);
    final other = Session();
    await expectLater(
      withBrowserPage(other, (_) async => throw StateError('failed')),
      throwsStateError,
    );
    expect(other.controller.isClosed, isTrue);
  });

  test('ConsoleGuard ignores default noise, honors allow patterns and formats failures cleanly', () {
    final guard = ConsoleGuard(
      allowedPatterns: [r'expected-\d+', 'literal[err'],
    );
    guard.recordConsoleError('[vite] connecting...');
    guard.recordConsoleError('Service Worker 404 not found');
    guard.recordConsoleError(
      'DevTools failed to load SourceMap: https://js.stripe.com/v3.js.map',
    );
    guard.recordConsoleError('expected-42');
    guard.recordConsoleError('literal[err happened');
    guard.assertClean();

    guard.recordConsoleError(
      'Unexpected failure',
      url: 'http://localhost:3000/app.js',
      lineNumber: 12,
    );
    guard.recordPageError('TypeError: boom');
    expect(guard.entries, hasLength(2));
    expect(
      guard.assertClean,
      throwsA(
        isA<StateError>().having(
          (e) => e.message,
          'message',
          allOf(
            contains('Browser console error(s) during test (2)'),
            contains('Unexpected failure'),
            contains('http://localhost:3000/app.js:12'),
            contains('TypeError: boom'),
          ),
        ),
      ),
    );
  });

  test('E2ELocatorExpect and E2EPageExpect poll matchers, negate, honor soft errors and surface strict mode', () async {
    var probeCalls = 0;
    final page = _ExpectSession((fn, args) {
      if (fn == 'info') {
        return {
          'ok': true,
          'title': 'Molecule   App',
          'url': 'http://127.0.0.1:3000/dashboard?tab=1',
        };
      }
      if (fn == 'expect') {
        final matcher = args[1] as String;
        if (matcher == 'toHaveText') {
          probeCalls++;
          return probeCalls < 2
              ? {'ok': true, 'pass': false, 'received': 'Loading'}
              : {'ok': true, 'pass': true, 'received': 'Ready'};
        }
        if (matcher == 'toBeVisible') {
          return {'ok': true, 'pass': false, 'received': 'hidden'};
        }
        if (matcher == 'toBeEnabled') {
          return {'ok': true, 'strict': true, 'count': 3};
        }
      }
      return {'ok': true};
    });
    final fixture = E2EFixture(page);
    await expectLocator(fixture.locator('#status')).toHaveText('Ready');
    expect(probeCalls, 2);
    await expectLocator(fixture.locator('#hidden')).not.toBeVisible();
    await expectPage(fixture).toHaveTitle('Molecule App');
    await expectPage(fixture).toHaveURL('/dashboard');
    await expectPage(fixture).toHaveURL('/dashboard?tab=1');
    await expectPage(fixture).not.toHaveURL('/login');

    final softErrors = <Error>[];
    await expectLocator(
      fixture.locator('.dup'),
      options: E2EExpectOptions(soft: true, softErrors: softErrors),
    ).toBeEnabled();
    expect(softErrors.single, isA<E2EStrictModeError>());
  });
}

class _ExpectSession implements E2ETransport {
  _ExpectSession(this.handler);
  final Map<String, Object?> Function(String fn, List<Object?> args) handler;
  final _events = StreamController<E2EEvent>.broadcast();

  @override
  Stream<E2EEvent> get events => _events.stream;
  @override
  Uri get url => Uri.parse('http://127.0.0.1:3000/dashboard?tab=1');
  @override
  Future<void> close() => _events.close();
  @override
  Future<E2EViewport> viewport(int width, int height) async =>
      (width: width, height: height);
  @override
  Future<void> navigate(
    E2ENavigation kind, {
    Uri? url,
    Duration? timeout,
  }) async {}
  @override
  Future<Object?> evaluate(
    String source, {
    Object? arg,
    Duration? timeout,
  }) async {
    final map = arg as Map<String, Object?>;
    return handler(map['fn'] as String, (map['args'] as List).cast<Object?>());
  }
}
