import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/src/routing_widgets.dart';

Widget _app(Widget child) =>
    Directionality(textDirection: TextDirection.ltr, child: child);

void main() {
  tearDown(reset);

  testWidgets(
    'RouterScope and RouterBuilder reactively render defineRoute matches, params, layout and notFound',
    (tester) async {
      final home = defineRoute(
        '/',
        (_, _, _) => const Text('Home'),
        name: 'home',
      );
      final shelf = defineRoute(
        '/shelves/:shelf',
        (_, params, location) =>
            Text('Shelf:${params['shelf']}:${location.param('tab') ?? 'all'}'),
        name: 'shelf',
      );
      expect(shelf.tablePath, 'shelves/:shelf');
      expect(
        shelf.href(
          {'shelf': 'sci-fi'},
          {
            'tab': ['saved'],
          },
        ),
        '/shelves/sci-fi?tab=saved',
      );
      expect(() => shelf.href(), throwsA(isA<I18nError>()));

      final router = AppRouter(
        routes: [home.toDefinition(), shelf.toDefinition()],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(
        _app(
          RouterScope(
            router: router,
            child: RouterBuilder(
              routes: [home, shelf],
              layout: (_, child, loc) =>
                  Column(children: [Text('Path:${loc.pathname}'), child]),
              notFound: (_) => const Text('404'),
            ),
          ),
        ),
      );

      expect(find.text('Path:/'), findsOneWidget);
      expect(find.text('Home'), findsOneWidget);

      await router.navigate('/shelves/fantasy?tab=recent');
      await tester.pump();
      expect(find.text('Path:/shelves/fantasy'), findsOneWidget);
      expect(find.text('Shelf:fantasy:recent'), findsOneWidget);

      await router.navigate('/missing');
      await tester.pump();
      expect(find.text('404'), findsOneWidget);

      router.back();
      await tester.pump();
      expect(find.text('Shelf:fantasy:recent'), findsOneWidget);
    },
  );

  testWidgets(
    'LazyPage shows loading fallback, fences stale async completions, caches visits and retries errors',
    (tester) async {
      final first = Completer<WidgetBuilder>();
      final second = Completer<WidgetBuilder>();
      final cache = <Object, WidgetBuilder>{};
      var pageKey = 'first';
      Future<WidgetBuilder> Function() currentLoader = () => first.future;
      Object? capturedError;

      Widget buildHost() => _app(
        LazyPage(
          loadKey: pageKey,
          loader: currentLoader,
          cache: cache,
          loading: (_) => const Text('Loading...'),
          onError: (err, _) => capturedError = err,
          errorBuilder: (_, error, _, retry) => Column(
            children: [
              Text('Error:$error'),
              GestureDetector(onTap: retry, child: const Text('Retry')),
            ],
          ),
        ),
      );

      await tester.pumpWidget(buildHost());
      expect(find.text('Loading...'), findsOneWidget);

      // Switch to second page before first finishes; stale completion must be fenced.
      pageKey = 'second';
      currentLoader = () => second.future;
      await tester.pumpWidget(buildHost());
      expect(find.text('Loading...'), findsOneWidget);

      first.complete((_) => const Text('Stale First'));
      await tester.pumpAndSettle();
      expect(find.text('Stale First'), findsNothing);
      expect(find.text('Loading...'), findsOneWidget);

      second.complete((_) => const Text('Fresh Second'));
      await tester.pumpAndSettle();
      expect(find.text('Fresh Second'), findsOneWidget);

      // Revisit cached page synchronously without loading flash.
      var cacheLoaderCalls = 0;
      pageKey = 'third';
      var shouldFail = true;
      currentLoader = () async {
        cacheLoaderCalls++;
        if (shouldFail) throw StateError('network down');
        return (_) => const Text('Recovered Third');
      };
      await tester.pumpWidget(buildHost());
      await tester.pumpAndSettle();
      expect(capturedError, isA<StateError>());
      expect(find.text('Error:Bad state: network down'), findsOneWidget);

      shouldFail = false;
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(find.text('Recovered Third'), findsOneWidget);
      expect(cacheLoaderCalls, 2);

      // Switching back to cached 'second' renders immediately without invoking loader.
      var neverCalled = false;
      pageKey = 'second';
      currentLoader = () async {
        neverCalled = true;
        return (_) => const Text('Unexpected');
      };
      await tester.pumpWidget(buildHost());
      expect(find.text('Fresh Second'), findsOneWidget);
      expect(neverCalled, isFalse);
    },
  );

  testWidgets(
    'ListRouteNav declares views, resets pagination on selection, preserves route params and honors disabled choices',
    (tester) async {
      final router = AppRouter(
        initialEntries: ['/orders?view=open&page=3'],
        basePath: '/console',
      );
      addTearDown(router.dispose);

      final seenStates = <String, ListRouteNavItemState>{};

      await tester.pumpWidget(
        _app(
          RouterScope(
            router: router,
            child: ListRouteNav(
              semanticsLabel: 'Order views',
              defaultSelection: 'all',
              selections: const {
                'all': ListRouteNavItem(path: '/orders', label: 'All'),
                'open': ListRouteNavItem(
                  path: '/orders',
                  query: {
                    'view': ['open'],
                  },
                  label: 'Open',
                ),
                'archived': ListRouteNavItem(
                  path: '/orders',
                  query: {
                    'view': ['archived'],
                  },
                  label: 'Archived',
                  disabled: true,
                ),
              },
              itemBuilder: (_, state, item, onTap) {
                seenStates[state.selection] = state;
                return GestureDetector(
                  onTap: onTap,
                  child: Text(
                    '${item.label}:${state.active ? "active" : "idle"}',
                  ),
                );
              },
              builder: (_, route) =>
                  Text('View:${route.selection}:Page:${route.page}'),
            ),
          ),
        ),
      );

      expect(find.text('Open:active'), findsOneWidget);
      expect(find.text('All:idle'), findsOneWidget);
      expect(find.text('View:open:Page:3'), findsOneWidget);
      expect(seenStates['all']?.href, '/console/orders');
      expect(seenStates['archived']?.href, isNull);
      expect(seenStates['archived']?.disabled, isTrue);

      // Tapping disabled item does not navigate.
      await tester.tap(find.text('Archived:idle'));
      await tester.pump();
      expect(router.location.toString(), '/orders?view=open&page=3');

      // Selecting 'all' navigates and resets page=3 back to page 1.
      await tester.tap(find.text('All:idle'));
      await tester.pumpAndSettle();
      expect(router.location.toString(), '/orders');
      expect(find.text('All:active'), findsOneWidget);
      expect(find.text('View:all:Page:1'), findsOneWidget);
    },
  );

  testWidgets(
    'RouterLink resolves activeClassName with exact vs prefix matching and navigates on tap',
    (tester) async {
      final router = AppRouter(
        initialEntries: ['/docs/getting-started'],
        basePath: '/portal',
      );
      addTearDown(router.dispose);
      var tapped = 0;

      await tester.pumpWidget(
        _app(
          RouterScope(
            router: router,
            child: Column(
              children: [
                RouterLink(
                  to: '/docs',
                  exact: false,
                  className: 'nav-link',
                  activeClassName: 'is-active',
                  builder: (_, isActive, href, classes) =>
                      Text('Prefix:$isActive:$href:$classes'),
                ),
                RouterLink(
                  to: '/docs',
                  exact: true,
                  className: 'nav-link',
                  activeClassName: 'is-active',
                  onTap: () => tapped++,
                  builder: (_, isActive, href, classes) =>
                      Text('Exact:$isActive:$href:$classes'),
                ),
                RouterLink(
                  to: '/settings?tab=profile',
                  label: 'Settings',
                  onTap: () => tapped++,
                ),
              ],
            ),
          ),
        ),
      );

      expect(
        find.text('Prefix:true:/portal/docs:nav-link is-active'),
        findsOneWidget,
      );
      expect(find.text('Exact:false:/portal/docs:nav-link'), findsOneWidget);

      await tester.tap(find.text('Settings'));
      await tester.pumpAndSettle();
      expect(tapped, 1);
      expect(router.location.toString(), '/settings?tab=profile');
      expect(find.text('Prefix:false:/portal/docs:nav-link'), findsOneWidget);

      await tester.tap(find.text('Exact:false:/portal/docs:nav-link'));
      await tester.pumpAndSettle();
      expect(tapped, 2);
      expect(router.location.pathname, '/docs');
      expect(
        find.text('Exact:true:/portal/docs:nav-link is-active'),
        findsOneWidget,
      );
    },
  );
}
