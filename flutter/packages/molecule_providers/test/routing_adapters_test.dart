import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/src/routes.dart';
import 'package:molecule_providers/src/routing_adapters.dart';
import 'package:molecule_providers/src/theme_controller.dart';

void main() {
  tearDown(reset);

  test('SvelteKit routeHref normalizes base paths, encodes params with RFC 3986 literals and validates missing required params', () {
    expect(
      routeHref('/shelves/[shelf]', params: {'shelf': 'reference/maps #1'}),
      '/shelves/reference%2Fmaps%20%231',
    );
    expect(
      routeHref(
        '/users/[id=int]/[[tab]]',
        params: {'id': 'alice@dev'},
        base: 'app/',
        query: {
          'sort': ['recent'],
        },
      ),
      '/app/users/alice@dev?sort=recent',
    );
    expect(
      routeHref(
        '/users/[id=int]/[[tab]]',
        params: {'id': '42', 'tab': 'activity'},
        base: '/console///',
      ),
      '/console/users/42/activity',
    );
    expect(
      routeHref(
        '/files/[...rest]',
        params: {'rest': 'docs/2026/my file.pdf'},
        base: '/',
      ),
      '/files/docs/2026/my%20file.pdf',
    );
    expect(routeHref('/docs/[[...slug]]', base: '/portal/'), '/portal/docs');
    expect(
      () => routeHref('/shelves/[shelf]'),
      throwsA(
        isA<I18nError>().having(
          (e) => e.key,
          'key',
          'routing.error.missingParam',
        ),
      ),
    );
  });

  test('Next.js middleware guard evaluates redirect, rewrite and allow rules across matchers', () async {
    final guard = createMiddlewareGuard([
      MiddlewareGuardRule(
        match: '/dashboard/*',
        check: (req) async =>
            req.cookie('token') == null ? '/login?next=${req.pathname}' : true,
      ),
      MiddlewareGuardRule(
        match: '/legacy/:slug',
        check: (req) => MiddlewareResult.rewrite('/v2${req.pathname}'),
      ),
      MiddlewareGuardRule(
        match: '/admin/*',
        check: (req) => req.header('x-role') == 'admin',
      ),
    ]);

    final denied = await guard(
      const MiddlewareRequest(
        url: 'https://app.test/dashboard/billing',
        pathname: '/dashboard/billing',
      ),
    );
    expect(denied.isRedirect, isTrue);
    expect(denied.destination, '/login?next=/dashboard/billing');

    final allowed = await guard(
      const MiddlewareRequest(
        url: 'https://app.test/dashboard/billing',
        pathname: '/dashboard/billing',
        cookies: {'token': 'abc'},
      ),
    );
    expect(allowed.allowed, isTrue);

    final rewritten = await guard(
      const MiddlewareRequest(
        url: 'https://app.test/legacy/post-1',
        pathname: '/legacy/post-1',
      ),
    );
    expect(rewritten.isRewrite, isTrue);
    expect(rewritten.destination, '/v2/legacy/post-1');

    final adminBlocked = await guard(
      const MiddlewareRequest(
        url: 'https://app.test/admin/users',
        pathname: '/admin/users',
        headers: {'X-Role': 'viewer'},
      ),
    );
    expect(adminBlocked.isRedirect, isTrue);
    expect(adminBlocked.destination, '/');

    final adminAllowed = await guard(
      const MiddlewareRequest(
        url: 'https://app.test/admin/users',
        pathname: '/admin/users',
        headers: {'X-Role': 'admin'},
      ),
    );
    expect(adminAllowed.shouldContinue, isTrue);
  });

  test('Next.js dynamicPath, parseCatchAllParams and createLinkHref handle [id], [...slug], [[...slug]], query and hash', () {
    expect(dynamicPath('/products/[id]', {'id': 'sku-9'}), '/products/sku-9');
    expect(
      dynamicPath('/blog/[...slug]', {
        'slug': ['2026', '12', 'hello world'],
      }),
      '/blog/2026/12/hello%20world',
    );
    expect(dynamicPath('/docs/[[...slug]]'), '/docs');
    expect(
      dynamicPath('/docs/[[...slug]]', {
        'slug': ['guides', 'auth'],
      }),
      '/docs/guides/auth',
    );
    expect(() => dynamicPath('/blog/[...slug]'), throwsA(isA<I18nError>()));

    expect(
      parseCatchAllParams('/blog/[...slug]', '/blog/2026/12/hello%20world?x=1'),
      ['2026', '12', 'hello world'],
    );
    expect(parseCatchAllParams('/docs/[[...slug]]', '/docs'), isEmpty);
    expect(parseCatchAllParams('/docs/[[...slug]]', '/docs/api/tokens#top'), [
      'api',
      'tokens',
    ]);
    expect(parseCatchAllParams('/blog/[...slug]', '/other/path'), isEmpty);

    expect(
      createLinkHref(
        '/products/[id]',
        params: {'id': '42'},
        query: {
          'tab': ['reviews'],
        },
        hash: 'details',
      ),
      '/products/42?tab=reviews#details',
    );
    expect(
      createLinkHref(
        '/users/:id',
        params: {'id': '7'},
        query: {
          'view': ['compact'],
        },
        hash: '#bio',
      ),
      '/users/7?view=compact#bio',
    );
  });

  test('React Navigation linking resolution and classifyRouteChange distinguish push, replace, pop, reset and none', () {
    const linking = LinkingConfig(
      prefixes: ['https://app.example.com', 'myapp://'],
      screens: {
        'Home': '/',
        'UserDetail': '/users/:id',
        'Settings': '/settings/:section',
      },
    );

    final resolved = resolveScreenFromPath(
      linking,
      'https://app.example.com/users/42?tab=posts',
    );
    expect(resolved, isNotNull);
    expect(resolved!.screen, 'UserDetail');
    expect(resolved.params, {'id': '42'});
    expect(resolveScreenFromPath(linking, '/unknown/route'), isNull);

    expect(
      resolvePathFromScreen(linking, 'UserDetail', {'id': 42}),
      '/users/42',
    );
    expect(resolvePathFromScreen(linking, 'MissingScreen'), '/');

    final s1 = NavigationSnapshot.fromRoutes(['home']);
    final s2 = NavigationSnapshot.fromRoutes(['home', 'detail']);
    final s3 = NavigationSnapshot.fromRoutes(['home', 'edit']);
    final s4 = NavigationSnapshot.fromRoutes(['home'], focusedIndex: 0);
    final s5 = NavigationSnapshot.fromRoutes(['login', 'otp']);

    expect(classifyRouteChange(s1, s1), RouteChangeType.none);
    expect(classifyRouteChange(s1, s2), RouteChangeType.push);
    expect(classifyRouteChange(s2, s3), RouteChangeType.replace);
    expect(classifyRouteChange(s2, s4), RouteChangeType.pop);
    expect(classifyRouteChange(s2, s5), RouteChangeType.reset);
  });

  testWidgets(
    'React Navigation toNavigationTheme and NavigationThemeBuilder map MoleculeTheme tokens reactively',
    (tester) async {
      final light = createLightTheme();
      final dark = createDarkTheme();
      final mappedLight = toNavigationTheme(light);
      expect(mappedLight.dark, isFalse);
      expect(mappedLight.colors.primary, light.color('primary'));
      expect(mappedLight.colors.background, light.color('background'));
      expect(mappedLight.colors.card, light.color('surface'));
      expect(mappedLight.colors.text, light.color('text'));
      expect(mappedLight.colors.border, light.color('border'));
      expect(mappedLight.colors.notification, light.color('error'));

      final controller = await ThemeController.create(
        themes: [light, dark],
        defaultTheme: 'light',
      );
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        Directionality(
          textDirection: TextDirection.ltr,
          child: NavigationThemeBuilder(
            controller: controller,
            builder: (_, navTheme) => Text(
              'dark:${navTheme.dark}:primary:${navTheme.colors.primary.toARGB32()}',
            ),
          ),
        ),
      );

      expect(
        find.text('dark:false:primary:${light.color('primary').toARGB32()}'),
        findsOneWidget,
      );

      await controller.toggleMode();
      await tester.pump();
      expect(
        find.text('dark:true:primary:${dark.color('primary').toARGB32()}'),
        findsOneWidget,
      );
    },
  );

  test('Framework adapter factories wire AppRouter with guards, basePath, scroll restoration and query sync', () async {
    final vue = createVueRouterProvider(
      basePath: '/workspace/',
      routes: const [RouteDefinition('/items/:id', name: 'item')],
      guards: [
        (to, from) => to.pathname == '/blocked'
            ? const GuardDecision.redirect('/login')
            : null,
      ],
    );
    addTearDown(vue.dispose);

    expect(vue.framework, RouterFramework.vueRouter);
    expect(vue.createHref('/items/7'), '/workspace/items/7');
    vue.recordScroll(0, 340);

    expect(await vue.navigate('/workspace/items/7?sort=asc'), isTrue);
    expect(vue.location.pathname, '/items/7');
    expect(vue.params, {'id': '7'});
    expect(vue.query.value, {
      'sort': ['asc'],
    });
    expect(vue.restoredScroll, const RouteScrollPosition(x: 0, y: 0));

    await vue.setQueryParam('sort', 'desc');
    expect(vue.query.value, {
      'sort': ['desc'],
    });

    // Pop back to root restores saved scroll offset.
    vue.back();
    expect(vue.location.pathname, '/');
    expect(vue.restoredScroll, const RouteScrollPosition(x: 0, y: 340));

    // Guard redirect works cleanly.
    expect(await vue.navigate('/blocked'), isTrue);
    expect(vue.location.pathname, '/login');

    // Verify remaining framework factory helpers instantiate properly.
    final angular = createAngularRouterProvider(basePath: '/ng');
    final reactRouter = createReactRouterProvider(hashMode: true);
    final solid = createSolidRouterProvider(basePath: '/solid');
    final next = createNextRouterProvider(basePath: '/next');
    final svelte = createSvelteKitRouterProvider(basePath: '/kit');
    final rn = createReactNavigationRouterProvider(
      linking: const LinkingConfig(
        screens: {'Home': '/', 'Item': '/items/:id'},
      ),
    );
    addTearDown(() {
      angular.dispose();
      reactRouter.dispose();
      solid.dispose();
      next.dispose();
      svelte.dispose();
      rn.dispose();
    });

    expect(angular.createHref('/home'), '/ng/home');
    expect(reactRouter.createHref('/home'), '#/home');
    expect(solid.createHref('/home'), '/solid/home');
    expect(next.createHref('/home'), '/next/home');
    expect(svelte.createHref('/home'), '/kit/home');
    await rn.navigate('/items/99');
    expect(rn.resolveScreen()?.screen, 'Item');
    expect(rn.resolveScreen()?.params, {'id': '99'});
  });
}
