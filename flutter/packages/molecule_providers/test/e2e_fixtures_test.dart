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
}
