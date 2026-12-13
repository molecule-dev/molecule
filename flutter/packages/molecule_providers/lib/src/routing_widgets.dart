import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:go_router/go_router.dart';
import 'package:molecule_core/molecule_core.dart';

import 'list_route.dart';
import 'routes.dart';

/// Reactive [ChangeNotifier] wrapper around [NavigationHistory] for Flutter
/// widget trees and framework router adapters.
class AppRouter extends ChangeNotifier {
  AppRouter({
    List<String> initialEntries = const ['/'],
    List<RouteDefinition> routes = const [],
    String basePath = '',
    bool hashMode = false,
    GoRouter? router,
  }) : this.fromHistory(
         NavigationHistory(
           initialEntries: initialEntries,
           routes: routes,
           basePath: basePath,
           hashMode: hashMode,
           router: router,
         ),
         ownsHistory: true,
       );

  AppRouter.fromHistory(this.history, {this.ownsHistory = false}) {
    _unsubscribe = history.subscribe((location, action) {
      _lastAction = action;
      notifyListeners();
    });
  }

  final NavigationHistory history;
  final bool ownsHistory;
  VoidCallback? _unsubscribe;
  NavigationAction? _lastAction;
  bool _disposed = false;

  RouteLocation get location => history.location;
  NavigationAction? get lastAction => _lastAction;
  RouteParams get params => history.params;
  List<RouteDefinition> get routes => history.routes;
  String get basePath => history.basePath;
  bool get hashMode => history.hashMode;

  void registerRoutes(List<RouteDefinition> additions) =>
      history.registerRoutes(additions);

  String generatePath(
    String name, {
    RouteParams params = const {},
    QueryParams query = const {},
  }) => history.generatePath(name, params: params, query: query);

  bool isActive(String pattern, {bool exact = false}) =>
      history.isActive(pattern, exact: exact);

  String createHref(String path) => history.createHref(path);

  VoidCallback subscribe(RouteListener listener) => history.subscribe(listener);

  VoidCallback addGuard(NavigationGuard guard) => history.addGuard(guard);

  Future<bool> navigate(
    String path, {
    bool replace = false,
    Object? state,
    bool preserveQuery = false,
    bool preserveHash = false,
  }) => history.navigate(
    path,
    replace: replace,
    state: state,
    preserveQuery: preserveQuery,
    preserveHash: preserveHash,
  );

  Future<bool> navigateTo(
    String name, {
    RouteParams params = const {},
    QueryParams query = const {},
    bool replace = false,
    Object? state,
  }) => history.navigateTo(
    name,
    params: params,
    query: query,
    replace: replace,
    state: state,
  );

  Future<bool> setQuery(QueryParams query, {bool replace = false}) =>
      history.setQuery(query, replace: replace);

  Future<bool> setQueryParam(
    String key,
    String? value, {
    bool replace = false,
  }) => history.setQueryParam(key, value, replace: replace);

  Future<bool> setHash(String hash, {bool replace = false}) =>
      history.setHash(hash, replace: replace);

  void go(int delta) => history.go(delta);
  void back() => history.back();
  void forward() => history.forward();

  /// Bonds the underlying [NavigationHistory] onto [navigationBond].
  void bondGlobal() => setProvider(navigationBond, history);

  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _unsubscribe?.call();
    _unsubscribe = null;
    if (ownsHistory) {
      history.destroy();
    }
    super.dispose();
  }
}

/// Exposes an [AppRouter] to descendant widgets and triggers rebuilds on route
/// changes.
class RouterScope extends InheritedNotifier<AppRouter> {
  const RouterScope({
    super.key,
    required AppRouter router,
    required super.child,
  }) : super(notifier: router);

  static AppRouter of(BuildContext context) {
    final scope = context.dependOnInheritedWidgetOfExactType<RouterScope>();
    final router = scope?.notifier;
    if (router == null) {
      throw StateError(
        'RouterScope.of() called without an ancestor RouterScope',
      );
    }
    return router;
  }

  static AppRouter? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<RouterScope>()?.notifier;

  static AppRouter read(BuildContext context) {
    final scope = context.getInheritedWidgetOfExactType<RouterScope>();
    final router = scope?.notifier;
    if (router == null) {
      throw StateError(
        'RouterScope.read() called without an ancestor RouterScope',
      );
    }
    return router;
  }
}

/// Builder invoked when a [DefinedRoute] matches the active location.
typedef RouteWidgetBuilder = Widget Function(
  BuildContext context,
  RouteParams params,
  RouteLocation location,
);

/// Declarative route pairing a path pattern with its widget builder and a
/// typed `href` generator.
class DefinedRoute {
  DefinedRoute({
    required String path,
    required this.builder,
    this.name,
    this.exact = true,
    this.requiresAuth = false,
    this.roles = const [],
    this.meta = const {},
  }) : path = path.startsWith('/') ? path : '/$path';

  final String path;
  final RouteWidgetBuilder builder;
  final String? name;
  final bool exact;
  final bool requiresAuth;
  final List<String> roles;
  final Map<String, Object?> meta;

  /// Route path without leading slash (matching Angular Router route tables).
  String get tablePath => path.replaceFirst(RegExp(r'^/+'), '');

  /// Converts to a core [RouteDefinition] for registration in [NavigationHistory].
  RouteDefinition toDefinition() => RouteDefinition(
    path,
    name: name,
    requiresAuth: requiresAuth,
    roles: roles,
    meta: meta,
  );

  /// Generates a concrete path from this route's declared pattern.
  String href([RouteParams params = const {}, QueryParams query = const {}]) =>
      generateRoutePath(path, params) + stringifyQuery(query);

  /// Matches [pathname] against this route's pattern.
  RouteMatchResult? match(String pathname) =>
      matchRoutePattern(path, pathname, exact: exact);
}

/// Declares a route whose path pattern is the single source of truth for both
/// matching and building links via [DefinedRoute.href].
DefinedRoute defineRoute(
  String path,
  RouteWidgetBuilder builder, {
  String? name,
  bool exact = true,
  bool requiresAuth = false,
  List<String> roles = const [],
  Map<String, Object?> meta = const {},
}) => DefinedRoute(
  path: path,
  builder: builder,
  name: name,
  exact: exact,
  requiresAuth: requiresAuth,
  roles: roles,
  meta: meta,
);

/// Reactively renders the first matching [DefinedRoute] for the active
/// [AppRouter] location.
class RouterBuilder extends StatelessWidget {
  const RouterBuilder({
    super.key,
    required this.routes,
    this.router,
    this.notFound,
    this.layout,
  });

  final List<DefinedRoute> routes;
  final AppRouter? router;
  final WidgetBuilder? notFound;
  final Widget Function(
    BuildContext context,
    Widget child,
    RouteLocation location,
  )?
  layout;

  Widget _buildFor(BuildContext context, AppRouter activeRouter) {
    final location = activeRouter.location;
    Widget matched = notFound?.call(context) ?? const SizedBox.shrink();
    for (final route in routes) {
      final result = route.match(location.pathname);
      if (result != null) {
        matched = route.builder(context, result.params, location);
        break;
      }
    }
    return layout?.call(context, matched, location) ?? matched;
  }

  @override
  Widget build(BuildContext context) {
    final explicit = router;
    if (explicit != null) {
      return ListenableBuilder(
        listenable: explicit,
        builder: (context, _) => _buildFor(context, explicit),
      );
    }
    return _buildFor(context, RouterScope.of(context));
  }
}

/// Signature for loading a deferred page builder.
typedef LazyPageLoader = Future<WidgetBuilder> Function();

/// Error builder for [LazyPage], receiving the failure and a [retry] trigger.
typedef LazyPageErrorBuilder = Widget Function(
  BuildContext context,
  Object error,
  StackTrace stackTrace,
  VoidCallback retry,
);

/// Deferred/async route page loader with per-page loading boundary, error
/// recovery, optional cache across visits, and stale-load fencing so an older
/// slow load can never overwrite a newer navigation's view.
class LazyPage extends StatefulWidget {
  const LazyPage({
    super.key,
    required this.loader,
    this.loadKey,
    this.loading,
    this.errorBuilder,
    this.onError,
    this.cache,
  });

  final LazyPageLoader loader;
  final Object? loadKey;
  final WidgetBuilder? loading;
  final LazyPageErrorBuilder? errorBuilder;
  final void Function(Object error, StackTrace stackTrace)? onError;
  final Map<Object, WidgetBuilder>? cache;

  @override
  State<LazyPage> createState() => _LazyPageState();
}

class _LazyPageState extends State<LazyPage> {
  WidgetBuilder? _loaded;
  Object? _error;
  StackTrace? _stackTrace;
  int _generation = 0;

  @override
  void initState() {
    super.initState();
    _startLoad();
  }

  @override
  void didUpdateWidget(covariant LazyPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.loader != widget.loader ||
        oldWidget.loadKey != widget.loadKey ||
        oldWidget.cache != widget.cache) {
      _startLoad();
    }
  }

  void _startLoad({bool bypassCache = false}) {
    final generation = ++_generation;
    final key = widget.loadKey;
    final cache = widget.cache;
    final cached = (!bypassCache && key != null && cache != null)
        ? cache[key]
        : null;
    if (cached != null) {
      _loaded = cached;
      _error = null;
      _stackTrace = null;
      return;
    }
    _loaded = null;
    _error = null;
    _stackTrace = null;
    widget.loader().then(
      (builder) {
        if (!mounted || generation != _generation) return;
        final activeCache = widget.cache;
        if (key != null && activeCache != null) {
          activeCache[key] = builder;
        }
        setState(() {
          _loaded = builder;
          _error = null;
          _stackTrace = null;
        });
      },
      onError: (Object error, StackTrace stackTrace) {
        if (!mounted || generation != _generation) return;
        widget.onError?.call(error, stackTrace);
        setState(() {
          _loaded = null;
          _error = error;
          _stackTrace = stackTrace;
        });
      },
    );
  }

  void _retry() {
    setState(() {
      _startLoad(bypassCache: true);
    });
  }

  @override
  Widget build(BuildContext context) {
    final loaded = _loaded;
    if (loaded != null) {
      return loaded(context);
    }
    final error = _error;
    if (error != null) {
      return widget.errorBuilder?.call(
            context,
            error,
            _stackTrace ?? StackTrace.empty,
            _retry,
          ) ??
          (widget.loading?.call(context) ?? const SizedBox.shrink());
    }
    return widget.loading?.call(context) ?? const SizedBox.shrink();
  }
}

/// One declared view in a [ListRouteNav].
class ListRouteNavItem {
  const ListRouteNavItem({
    required this.path,
    required this.label,
    this.labelWidget,
    this.query = const {},
    this.params,
    this.requiresAuth = false,
    this.disabled = false,
  });

  final String path;
  final String label;
  final Widget? labelWidget;
  final QueryParams query;
  final RouteParams? params;
  final bool requiresAuth;
  final bool disabled;
}

/// URL-derived state for a single item rendered by [ListRouteNav].
class ListRouteNavItemState {
  const ListRouteNavItemState({
    required this.selection,
    required this.active,
    required this.disabled,
    required this.href,
    required this.to,
  });

  final String selection;
  final bool active;
  final bool disabled;
  final String? href;
  final String? to;
}

/// Custom item builder for [ListRouteNav].
typedef ListRouteNavItemBuilder = Widget Function(
  BuildContext context,
  ListRouteNavItemState state,
  ListRouteNavItem item,
  VoidCallback? onTap,
);

/// Declarative URL-backed navigation between list/detail views, backed by
/// [ListRoute] and [AppRouter].
class ListRouteNav extends StatelessWidget {
  const ListRouteNav({
    super.key,
    required this.semanticsLabel,
    required this.selections,
    this.defaultSelection,
    this.pageSize = 20,
    this.pageParam = 'page',
    this.filters = const {},
    this.routeParams = const {},
    this.auth,
    this.router,
    this.itemBuilder,
    this.builder,
    this.autoRedirect = false,
  });

  final String semanticsLabel;
  final Map<String, ListRouteNavItem> selections;
  final String? defaultSelection;
  final int pageSize;
  final String pageParam;
  final Map<String, ListRouteFilter> filters;
  final RouteParams routeParams;
  final ListAuth? auth;
  final AppRouter? router;
  final ListRouteNavItemBuilder? itemBuilder;
  final Widget Function(BuildContext context, ListRoute route)? builder;
  final bool autoRedirect;

  Widget _buildWithRouter(BuildContext context, AppRouter activeRouter) {
    final currentParams = {...activeRouter.params, ...routeParams};
    final resolvedSelections = <String, ListRouteSelection>{
      for (final entry in selections.entries)
        entry.key: ListRouteSelection(
          entry.value.params != null
              ? generateRoutePath(entry.value.path, {
                  ...currentParams,
                  ...entry.value.params!,
                })
              : entry.value.path,
          query: entry.value.query,
          requiresAuth: entry.value.requiresAuth,
        ),
    };

    final listRoute = ListRoute(
      activeRouter.history,
      pageSize: pageSize,
      pageParam: pageParam,
      filtersConfig: filters,
      selections: resolvedSelections,
      defaultSelection: defaultSelection,
      routeParams: currentParams,
      auth: auth,
    );

    if (autoRedirect && listRoute.redirectTo != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        unawaited(listRoute.redirect());
      });
    }

    final items = <Widget>[];
    for (final entry in selections.entries) {
      final key = entry.key;
      final item = entry.value;
      final active = listRoute.selection == key;
      final disabled = item.disabled;
      final to = disabled ? null : listRoute.href(selection: key);
      final href = to == null ? null : activeRouter.createHref(to);
      final itemState = ListRouteNavItemState(
        selection: key,
        active: active,
        disabled: disabled,
        href: href,
        to: to,
      );
      final VoidCallback? onTap = to == null
          ? null
          : () {
              followRouterLink(activeRouter.history, to);
            };

      final rendered =
          itemBuilder?.call(context, itemState, item, onTap) ??
          GestureDetector(
            key: ValueKey('list-route-$key'),
            onTap: onTap,
            child: item.labelWidget ?? Text(item.label),
          );

      items.add(
        Semantics(
          link: true,
          enabled: !disabled,
          selected: active,
          label: item.label,
          child: rendered,
        ),
      );
    }

    final nav = Semantics(
      label: semanticsLabel,
      container: true,
      child: Row(mainAxisSize: MainAxisSize.min, children: items),
    );

    final body = builder?.call(context, listRoute);
    if (body == null) return nav;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [nav, body],
    );
  }

  @override
  Widget build(BuildContext context) {
    final explicit = router;
    if (explicit != null) {
      return ListenableBuilder(
        listenable: explicit,
        builder: (context, _) => _buildWithRouter(context, explicit),
      );
    }
    return _buildWithRouter(context, RouterScope.of(context));
  }
}

/// Interactive link widget backed by [AppRouter] and [followRouterLink], with
/// exact or prefix active-state detection and optional class-name resolution.
class RouterLink extends StatelessWidget {
  const RouterLink({
    super.key,
    required this.to,
    this.child,
    this.label,
    this.router,
    this.exact = false,
    this.replace,
    this.state,
    this.disabled = false,
    this.origin,
    this.target,
    this.className,
    this.activeClassName,
    this.style,
    this.activeStyle,
    this.onTap,
    this.builder,
  });

  final String to;
  final Widget? child;
  final String? label;
  final AppRouter? router;
  final bool exact;
  final bool? replace;
  final Object? state;
  final bool disabled;
  final Uri? origin;
  final String? target;
  final String? className;
  final String? activeClassName;
  final TextStyle? style;
  final TextStyle? activeStyle;
  final VoidCallback? onTap;
  final Widget Function(
    BuildContext context,
    bool isActive,
    String href,
    String resolvedClassName,
  )?
  builder;

  bool _isActive(AppRouter activeRouter) {
    final resolved = resolveLinkPath(to, origin: origin);
    if (resolved == null) return false;
    final targetPath = RouteLocation(resolved).pathname;
    return activeRouter.isActive(targetPath, exact: exact);
  }

  String _resolvedClassName(bool isActive) {
    final parts = <String>[
      if (className != null && className!.trim().isNotEmpty) className!.trim(),
      if (isActive &&
          activeClassName != null &&
          activeClassName!.trim().isNotEmpty)
        activeClassName!.trim(),
    ];
    return parts.join(' ');
  }

  Widget _buildFor(BuildContext context, AppRouter activeRouter) {
    final isActive = _isActive(activeRouter);
    final resolved = resolveLinkPath(to, origin: origin);
    final href = resolved != null ? activeRouter.createHref(resolved) : to;
    final resolvedClass = _resolvedClassName(isActive);

    void handleTap() {
      if (disabled) return;
      onTap?.call();
      followRouterLink(
        activeRouter.history,
        to,
        origin: origin,
        target: target,
        replace: replace,
        state: state,
      );
    }

    final content =
        builder?.call(context, isActive, href, resolvedClass) ??
        child ??
        Text(label ?? to, style: isActive ? (activeStyle ?? style) : style);

    return Semantics(
      link: true,
      enabled: !disabled,
      selected: isActive,
      label: label,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: disabled ? null : handleTap,
        child: content,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final explicit = router;
    if (explicit != null) {
      return ListenableBuilder(
        listenable: explicit,
        builder: (context, _) => _buildFor(context, explicit),
      );
    }
    return _buildFor(context, RouterScope.of(context));
  }
}
