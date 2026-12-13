import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('list routes select the most specific query and preserve navigation state, unrelated filters and anchors', () async {
    final history = NavigationHistory();
    await history.navigate(
      '/org/foo%20bar?mode=all&tag=x&tag=y&page=3#table',
      state: 24,
    );
    ListRoute read() => ListRoute(
      history,
      selections: const {
        'main': ListRouteSelection('/org/:id'),
        'all': ListRouteSelection(
          '/org/:id',
          query: {
            'mode': ['all'],
          },
        ),
        'open': ListRouteSelection(
          '/org/:id',
          query: {
            'mode': ['open'],
          },
        ),
      },
      filtersConfig: const {
        'team': ListRouteFilter(param: 'id'),
        'order': ListRouteFilter(defaultValue: 'down'),
      },
    );
    final list = read();
    expect(list.selection, 'all');
    expect(list.params['id'], 'foo bar');
    expect(list.filters, {'team': 'foo bar', 'order': 'down'});
    expect(list.offset, 40);
    expect(list.page, 3);
    expect(
      list.href(filters: {'order': 'down'}),
      '/org/foo%20bar?mode=all&tag=x&tag=y&page=3#table',
    );
    await list.setFilters({'team': 'new/value', 'order': 'up'});
    expect(
      history.location.toString(),
      '/org/new%2Fvalue?mode=all&tag=x&tag=y&order=up#table',
    );
    await read().select('open');
    expect(read().selection, 'open');
    expect(history.location.state, 24);
    await read().setPage(4);
    expect(read().offset, 60);
    final invalid = throwsA(isA<I18nError>());
    expect(() => read().href(page: 0), invalid);
    expect(() => read().href(page: 9007199254740991), invalid);
    expect(() => read().href(selection: 'absent'), invalid);
    expect(() => read().href(filters: {'team': null}), invalid);
    expect(() => read().href(filters: {'missing': 'a'}), invalid);
    expect(() => ListRoute(history, pageSize: 0), invalid);
    history.destroy();
  });
  test('protected lists defer until settled, redirect once with return URL, and validate page offsets', () async {
    final history = NavigationHistory(
      initialEntries: ['/home', '/private?page=999999999999999#items'],
    );
    const choices = {
      'only': ListRouteSelection('/private', requiresAuth: true),
    };
    expect(
      () => ListRoute(history, selections: choices),
      throwsA(isA<I18nError>()),
    );
    ListRoute read(RouteAuthStatus status) => ListRoute(
      history,
      selections: choices,
      auth: (status: status, redirectTo: '/login'),
    );
    for (final status in RouteAuthStatus.values) {
      final list = read(status);
      expect(list.page, 1);
      expect(list.canLoad, status == RouteAuthStatus.authenticated);
      if (status != RouteAuthStatus.unauthenticated)
        expect(await list.redirect(), isFalse);
    }
    final from = history.location.toString();
    expect(await read(RouteAuthStatus.unauthenticated).redirect(), isTrue);
    expect(history.location.pathname, '/login');
    expect(history.location.state, {'returnTo': from});
    history.back();
    expect(history.location.pathname, '/home');
  });
  test('links preserve external handling for modifiers and replace duplicate destinations', () {
    final history = NavigationHistory(initialEntries: ['/home', '/here']);
    expect(followRouterLink(history, '/other', modified: true), isFalse);
    expect(followRouterLink(history, '/other', target: '_blank'), isFalse);
    expect(followRouterLink(history, '/other', primary: false), isFalse);
    expect(followRouterLink(history, '/other', prevented: true), isFalse);
    expect(followRouterLink(history, '//outside.test'), isFalse);
    expect(followRouterLink(history, '/here', state: 'same'), isTrue);
    expect(history.location.state, 'same');
    history.back();
    expect(history.location.pathname, '/home');
    expect(normalizePath('/a///'), '/a');
    expect(normalizePath('/'), '/');
    expect(
      resolvePath('../sibling', '/parent/nested/child'),
      '/parent/sibling',
    );
  });
}
