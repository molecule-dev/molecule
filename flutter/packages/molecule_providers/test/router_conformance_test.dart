import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  testWidgets(
    'Native navigation distinguishes repeated URLs, replacement and entry-local extras',
    (tester) async {
      final router = const GoRouterProvider().createRouter(
        initialLocation: '/one',
        routes: [
          for (final path in ['/one', '/two'])
            GoRoute(path: path, builder: (_, state) => Text(state.uri.path)),
        ],
      );
      await tester.pumpWidget(MaterialApp.router(routerConfig: router));
      await tester.pumpAndSettle();
      final history = NavigationHistory(router: router);
      final changes = <NavigationAction>[];
      history.subscribe((_, action) => changes.add(action));
      await history.navigate('/two', state: 'first');
      await tester.pumpAndSettle();
      final first = history.location.key;
      unawaited(router.push<void>('/two', extra: 'second'));
      await tester.pumpAndSettle();
      final second = history.location.key;
      expect(second, isNot(first));
      expect(history.location.state, 'second');
      unawaited(router.replace<void>('/two?edited=1', extra: 'changed'));
      await tester.pumpAndSettle();
      expect(history.location.key, second);
      expect(history.location.state, 'changed');
      router.pop();
      await tester.pumpAndSettle();
      expect(history.location.key, first);
      expect(history.location.state, 'first');
      expect(changes, [
        NavigationAction.push,
        NavigationAction.push,
        NavigationAction.replace,
        NavigationAction.pop,
      ]);
      history.destroy();
      await tester.pumpWidget(const SizedBox());
      router.dispose();
    },
  );
  for (final base in ['', '/app']) {
    testWidgets(
      'Router contract under "$base" tracks native pushes, back, replacement and state once per entry',
      (tester) async {
        final router = const GoRouterProvider().createRouter(
          initialLocation: '/one',
          routes: [
            for (final path in ['/one', '/two', '/users/:id'])
              GoRoute(
                path: path,
                builder: (_, state) =>
                    Text(state.pathParameters['id'] ?? state.uri.toString()),
              ),
          ],
        );
        await tester.pumpWidget(MaterialApp.router(routerConfig: router));
        await tester.pumpAndSettle();
        final history = NavigationHistory(router: router, basePath: base);
        final heard = <(String, NavigationAction)>[];
        final stop = history.subscribe(
          (location, action) => heard.add((location.toString(), action)),
        );
        expect(history.createHref('/users/a%20b'), '$base/users/a%20b');
        expect(history.createHref('?tab=2#top'), '$base/one?tab=2#top');
        final first = history.location.key;
        unawaited(
          router.push<void>('/users/Ada%20Lovelace?x=1#h', extra: 'native'),
        );
        await tester.pumpAndSettle();
        expect(find.text('Ada Lovelace'), findsOneWidget);
        expect(history.params, {'id': 'Ada Lovelace'});
        expect(history.location.state, 'native');
        expect(heard, [('/users/Ada%20Lovelace?x=1#h', NavigationAction.push)]);
        router.pop();
        await tester.pumpAndSettle();
        expect(history.location.key, first);
        expect(heard.last, ('/one', NavigationAction.pop));
        heard.clear();
        await history.navigate('/two', state: ['x', 1]);
        await tester.pumpAndSettle();
        final key = history.location.key;
        expect(router.state.extra, ['x', 1]);
        await history.navigate(
          '/users/50%25%20off',
          replace: true,
          state: {'n': 2},
        );
        await tester.pumpAndSettle();
        expect(history.location.key, key);
        expect(history.params, {'id': '50% off'});
        expect(find.text('50% off'), findsOneWidget);
        expect(heard, [
          ('/two', NavigationAction.push),
          ('/users/50%25%20off', NavigationAction.replace),
        ]);
        router.pop();
        await tester.pumpAndSettle();
        expect(history.location.key, first);
        expect(router.state.uri.path, '/one');
        history.forward();
        await tester.pumpAndSettle();
        expect(history.location.state, {'n': 2});
        expect(router.state.extra, {'n': 2});
        expect(history.location.key, key);
        history.back();
        await tester.pumpAndSettle();
        expect(heard.skip(2), [
          ('/one', NavigationAction.pop),
          ('/users/50%25%20off', NavigationAction.pop),
          ('/one', NavigationAction.pop),
        ]);
        stop();
        router.go('/two');
        await tester.pumpAndSettle();
        expect(heard, hasLength(5));
        expect(history.location.pathname, '/two');
        history.destroy();
        router.go('/one');
        await tester.pumpAndSettle();
        expect(history.location.pathname, '/two');
        await tester.pumpWidget(const SizedBox());
        router.dispose();
      },
    );
  }
}
