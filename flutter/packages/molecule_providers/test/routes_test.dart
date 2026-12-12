import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  tearDown(reset);
  test('route matching handles optional segments, exact boundaries, escaped values and splats', () {
    expect(
      matchRoutePattern('/store/:id?/edit', '/STORE/edit/')!.params,
      isEmpty,
    );
    expect(matchRoutePattern('/store/:id?/edit', '/store/a%2Fb/edit')!.params, {
      'id': 'a/b',
    });
    expect(matchRoutePattern('/a.b', '/axb'), isNull);
    expect(matchRoutePattern('/a', '/ab', exact: false), isNull);
    expect(matchRoutePattern('/a', '/a/b', exact: false)!.isExact, isFalse);
    expect(matchRoutePattern('/files/*', '/files/path/sub')!.params, {
      '*': 'path/sub',
    });
    expect(matchRoutePattern('/files/*', '/files')!.params, {'*': ''});
    expect(decodeParam('%zz'), '%zz');
    expect(generateRoutePath('/shop/:id?/*', {'*': 'a b/c'}), '/shop/a%20b/c');
    expect(() => generateRoutePath('/:id', {}), throwsA(isA<I18nError>()));
  });
  test('nested names, history actions, repeated query values, preservation and truncation', () async {
    final r = NavigationHistory(
      basePath: '/client/',
      routes: const [
        RouteDefinition(
          '/a/:group',
          children: [RouteDefinition('b/:id', name: 'detail')],
        ),
      ],
    );
    bond(navigationBond, r);
    expect(getProvider(navigationBond), same(r));
    final log = <NavigationAction>[];
    final stop = r.subscribe((_, a) => log.add(a));
    await r.navigateTo(
      'detail',
      params: {'group': 'red team', 'id': 'a/b'},
      query: {
        'tag': ['a b', 'c'],
      },
      state: 'client',
    );
    expect(r.location.toString(), '/a/red%20team/b/a%2Fb?tag=a+b&tag=c');
    expect(r.params, {'group': 'red team', 'id': 'a/b'});
    expect(r.location.param('tag'), 'a b');
    expect(r.location.query['tag'], ['a b', 'c']);
    expect(r.isActive('/a'), isTrue);
    expect(r.isActive('/a', exact: true), isFalse);
    await r.setHash('top', replace: true);
    expect(r.location.state, 'client');
    expect(
      r.createHref('?search=one'),
      '/client/a/red%20team/b/a%2Fb?search=one',
    );
    await r.navigate('/more', preserveHash: true, preserveQuery: true);
    expect(r.location.toString(), '/more?tag=a+b&tag=c#top');
    await r.setQueryParam('tag', null, replace: true);
    expect(r.location.toString(), '/more#top');
    r.back();
    expect(r.location.state, 'client');
    r.forward();
    r.back();
    expect(log, [
      NavigationAction.push,
      NavigationAction.replace,
      NavigationAction.push,
      NavigationAction.replace,
      ...List.filled(3, NavigationAction.pop),
    ]);
    stop();
    await r.navigate('/new');
    r.forward();
    expect(r.location.pathname, '/new');
    expect(log, hasLength(7));
    expect(() => r.generatePath('missing'), throwsA(isA<I18nError>()));
    r.destroy();
    await expectLater(r.navigate('/'), throwsStateError);
  });
  test('navigation guards reject stale work and cycles while respecting replace redirects', () async {
    final r = NavigationHistory(initialEntries: ['/home', '/work']);
    final gate = Completer<GuardDecision?>();
    final remove = r.addGuard(
      (to, _) => switch (to.pathname) {
        '/blocked' => const GuardDecision.block(),
        '/slow' => gate.future,
        '/secret' => const GuardDecision.redirect('/login', replace: true),
        '/cycle' => const GuardDecision.redirect('/cycle'),
        _ => null,
      },
    );
    expect(await r.navigate('/blocked'), isFalse);
    final pending = r.navigate('/slow');
    await r.navigate('/secret', state: 42);
    gate.complete(null);
    expect(await pending, isFalse);
    expect(r.location.pathname, '/login');
    expect(r.location.state, isNull);
    r.back();
    expect(r.location.pathname, '/home');
    await expectLater(r.navigate('/cycle'), throwsStateError);
    remove();
    expect(await r.navigate('/blocked'), isTrue);
    r.destroy();
  });
  test('consumed parameters restore entry-local values without keeping secrets in links', () async {
    final r = NavigationHistory(
      initialEntries: ['/a?q=one&other=keep#top'],
      hashMode: true,
    );
    final q = ConsumedSearchParam(r, 'q')..connect();
    expect(q.value, 'one');
    expect(r.location.toString(), '/a?other=keep#top');
    expect(r.createHref('/b'), '#/b');
    q.set('custom');
    await r.navigate('/b?q=two');
    expect(q.value, 'two');
    r.back();
    expect(q.value, 'custom');
    r.forward();
    expect(q.value, 'two');
    q.dispose();
    await r.navigate('/c?q=three');
    expect(r.location.param('q'), 'three');
    final origin = Uri.parse('https://example.test');
    expect(
      resolveLinkPath('https://example.test/a?b#c', origin: origin),
      '/a?b#c',
    );
    for (final link in [
      '//external.test',
      'mailto:user@example.test',
      'https://example.test:8443/path',
    ]) {
      expect(resolveLinkPath(link, origin: origin), isNull);
    }
    r.destroy();
  });
  test('signed out rejection waits for session, avoids stale redirects and detaches', () async {
    final history = NavigationHistory(initialEntries: ['/private']);
    final events = StreamController<RequestRejection>.broadcast(sync: true);
    final session = ValueNotifier(RouteAuthStatus.loading);
    final stop = redirectSignedOutRejections(
      history,
      errors: events.stream,
      session: session,
    );
    void reject() => events.add((method: 'GET', sentCredentials: false));
    reject();
    await history.navigate('/other');
    session.value = RouteAuthStatus.unauthenticated;
    events.add((method: 'POST', sentCredentials: false));
    events.add((method: 'GET', sentCredentials: true));
    expect(history.location.pathname, '/other');
    session.value = RouteAuthStatus.authenticated;
    reject();
    session.value = RouteAuthStatus.loading;
    reject();
    reject();
    expect(history.location.pathname, '/other');
    session.value = RouteAuthStatus.unauthenticated;
    expect(history.location.pathname, '/login');
    expect(
      ((history.location.state as Map)['from'] as RouteLocation).pathname,
      '/other',
    );
    reject();
    history.back();
    expect(history.location.pathname, '/private');
    stop();
    reject();
    expect(history.location.pathname, '/private');
    await events.close();
    history.destroy();
    session.dispose();
  });
  testWidgets(
    'bonded go router synchronizes programmatic and external navigation',
    (tester) async {
      bond(routingBond, const GoRouterProvider());
      final router = getProvider(routingBond).createRouter(
        routes: [
          for (final path in ['/', '/a', '/b'])
            GoRoute(path: path, builder: (_, _) => Text(path)),
        ],
      );
      final history = NavigationHistory(router: router);
      await tester.pumpWidget(MaterialApp.router(routerConfig: router));
      await tester.pumpAndSettle();
      await history.navigate('/a');
      await tester.pumpAndSettle();
      expect(find.text('/a'), findsOneWidget);
      router.go('/b');
      await tester.pumpAndSettle();
      expect(history.location.pathname, '/b');
      history.back();
      await tester.pumpAndSettle();
      expect(find.text('/a'), findsOneWidget);
      await history.navigate('/b', replace: true);
      await tester.pumpAndSettle();
      expect(find.text('/b'), findsOneWidget);
      expect(history.location.pathname, '/b');
      history.back();
      await tester.pumpAndSettle();
      expect(find.text('/'), findsOneWidget);
      history.destroy();
      await tester.pumpWidget(const SizedBox());
      router.dispose();
    },
  );
}
