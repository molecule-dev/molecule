import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:go_router/go_router.dart';
import 'package:molecule_core/molecule_core.dart';

enum NavigationAction { push, replace, pop }

typedef QueryParams = Map<String, List<String>>;
typedef RouteParams = Map<String, String>;
typedef RouteListener = void Function(RouteLocation, NavigationAction);
typedef NavigationGuard = FutureOr<GuardDecision?> Function(
  RouteLocation,
  RouteLocation,
);
typedef RouteMatchResult = ({
  String pathname,
  RouteParams params,
  bool isExact,
});

class GuardDecision {
  const GuardDecision.block() : path = null, replace = null;
  const GuardDecision.redirect(String this.path, {this.replace});
  final String? path;
  final bool? replace;
}

class RouteDefinition {
  const RouteDefinition(
    this.path, {
    this.name,
    this.children = const [],
    this.requiresAuth = false,
    this.roles = const [],
    this.meta = const {},
  });
  final String path;
  final String? name;
  final List<RouteDefinition> children;
  final bool requiresAuth;
  final List<String> roles;
  final Map<String, Object?> meta;
}

String decodeParam(String value) {
  try {
    return Uri.decodeComponent(value);
  } on FormatException {
    return value;
  } on ArgumentError {
    return value;
  }
}

RouteMatchResult? matchRoutePattern(
  String pattern,
  String path, {
  bool exact = true,
  bool caseSensitive = false,
}) {
  final names = <String>[];
  final source = StringBuffer('^');
  final segments = pattern.split('/').where((part) => part.isNotEmpty);
  for (final part in segments) {
    if (part == '*') {
      names.add('*');
      source.write('(?:/(.*))?');
      continue;
    }
    final optional = part.endsWith('?');
    final token = optional ? part.substring(0, part.length - 1) : part;
    if (optional) source.write('(?:');
    source.write('/');
    if (token.startsWith(':')) {
      names.add(token.substring(1));
      source.write('([^/]+)');
    } else {
      source.write(RegExp.escape(token));
    }
    if (optional) source.write(')?');
  }
  if (segments.isEmpty && !exact) source.write('/');
  if (exact) {
    source.write(r'/*$');
  } else if (segments.isNotEmpty) {
    source.write(r'(?=/|$)');
  }
  final m = RegExp(
    source.toString(),
    caseSensitive: caseSensitive,
  ).firstMatch(path);
  if (m == null) return null;
  final params = <String, String>{};
  for (final (i, name) in names.indexed) {
    final value = m.group(i + 1);
    if (value != null || name == '*') params[name] = decodeParam(value ?? '');
  }
  return (pathname: m.group(0)!, params: params, isExact: m.end == path.length);
}

String generateRoutePath(String pattern, RouteParams params) {
  final parts = <String>[];
  for (final segment in pattern.split('/')) {
    if (segment.isEmpty) continue;
    final optional = segment.endsWith('?');
    final token = optional ? segment.substring(0, segment.length - 1) : segment;
    if (!token.startsWith(':') && token != '*') {
      parts.add(token);
      continue;
    }
    final key = token == '*' ? token : token.substring(1);
    final value = params[key];
    if (value == null) {
      if (optional || token == '*') continue;
      throw I18nError(
        'routing.error.missingParam',
        values: {'name': key, 'pattern': pattern},
        fallback: 'Missing param "{{name}}" for path "{{pattern}}"',
      );
    }
    parts.add(
      key == '*'
          ? value.split('/').map(Uri.encodeComponent).join('/')
          : Uri.encodeComponent(value),
    );
  }
  return '/${parts.join('/')}';
}

String stringifyQuery(QueryParams query) {
  final result = [
    for (final entry in query.entries)
      for (final value in entry.value)
        '${Uri.encodeQueryComponent(entry.key)}=${Uri.encodeQueryComponent(value)}',
  ].join('&');
  return result.isEmpty ? '' : '?$result';
}

class RouteLocation {
  RouteLocation(String path, {this.state, this.key}) : uri = Uri.parse(path) {
    if (uri.hasScheme || uri.hasAuthority)
      throw ArgumentError('Use an internal route');
  }
  final Uri uri;
  final Object? state;
  final int? key;
  String get pathname => uri.path.isEmpty ? '/' : uri.path;
  String get search => uri.hasQuery ? '?${uri.query}' : '';
  String get hash => uri.hasFragment ? '#${uri.fragment}' : '';
  QueryParams get query => uri.queryParametersAll;
  String? param(String name) => query[name]?.firstOrNull;
  @override
  String toString() => pathname + search + hash;
}

String? resolveLinkPath(String target, {Uri? origin}) {
  final uri = Uri.tryParse(target);
  if (uri == null) return null;
  if (!uri.hasScheme && !uri.hasAuthority) return target;
  if (origin == null ||
      !origin.hasAuthority ||
      !['http', 'https'].contains(origin.scheme))
    return null;
  final url = origin.resolveUri(uri);
  if (!url.hasAuthority ||
      url.scheme != origin.scheme ||
      url.origin != origin.origin)
    return null;
  return (url.path.isEmpty ? '/' : url.path) +
      (url.hasQuery ? '?${url.query}' : '') +
      (url.hasFragment ? '#${url.fragment}' : '');
}

const navigationBond = Bond<NavigationHistory>('router');

/// Entry-based navigation with optional synchronization to Flutter's GoRouter.
class NavigationHistory {
  NavigationHistory({
    List<String> initialEntries = const ['/'],
    List<RouteDefinition> routes = const [],
    this.basePath = '',
    this.hashMode = false,
    this.router,
  }) {
    registerRoutes(routes);
    for (final path in initialEntries) {
      _entries.add(RouteLocation(path, key: _serial++));
    }
    if (router != null) {
      final info = router!.routeInformationProvider.value;
      _entries.clear();
      _entries.add(RouteLocation(info.uri.toString(), key: _serial++));
      final current = router!.routerDelegate.currentConfiguration;
      if (current.isNotEmpty) {
        final state = router!.state;
        _entries[0] = RouteLocation(
          state.uri.toString(),
          state: state.extra,
          key: _entries.first.key,
        );
        _depth = current.matches.length;
      }
      router!.routerDelegate.addListener(_external);
    }
    if (_entries.isEmpty) _entries.add(RouteLocation('/', key: _serial++));
    _position = _entries.length - 1;
  }
  final GoRouter? router;
  final String basePath;
  final bool hashMode;
  final _entries = <RouteLocation>[];
  final _definitions = <RouteDefinition>[];
  final _flat = <({String path, String? name})>[];
  final _listeners = <RouteListener>{};
  final _guards = <NavigationGuard>[];
  String? _pendingNative;
  int _depth = 0;
  int _position = 0, _serial = 0, _attempt = 0;
  bool _closed = false;
  RouteLocation get location => _entries[_position];
  List<RouteDefinition> get routes => List.unmodifiable(_definitions);
  RouteParams get params {
    for (final entry in _flat) {
      final m = matchRoutePattern(entry.path, location.pathname);
      if (m != null) return m.params;
    }
    final native = router;
    if (native != null &&
        native.routerDelegate.currentConfiguration.isNotEmpty &&
        native.state.uri.path == location.pathname) {
      return Map.unmodifiable(native.state.pathParameters);
    }
    return {};
  }

  void registerRoutes(List<RouteDefinition> additions) {
    void visit(RouteDefinition def, String prefix) {
      final path = '$prefix/${def.path}'.replaceAll(RegExp('/+'), '/');
      _flat.add((path: path, name: def.name));
      for (final child in def.children) {
        visit(child, path);
      }
    }

    _definitions.addAll(additions);
    for (final def in additions) {
      visit(def, '');
    }
  }

  String generatePath(
    String name, {
    RouteParams params = const {},
    QueryParams query = const {},
  }) {
    final route = _flat.where((e) => e.name == name).firstOrNull;
    if (route == null)
      throw I18nError(
        'routing.error.routeNotFound',
        values: {'name': name},
        fallback: 'Route "{{name}}" not found',
      );
    return generateRoutePath(route.path, params) + stringifyQuery(query);
  }

  bool isActive(String pattern, {bool exact = false}) =>
      matchRoutePattern(pattern, location.pathname, exact: exact) != null;
  String _target(
    String path, {
    bool preserveQuery = false,
    bool preserveHash = false,
  }) {
    final next = RouteLocation(path);
    final same = path.startsWith('?') || path.startsWith('#');
    return (same ? location.pathname : next.pathname) +
        (next.uri.hasQuery || !preserveQuery ? next.search : location.search) +
        (next.uri.hasFragment || !preserveHash ? next.hash : location.hash);
  }

  String createHref(String path) => hashMode
      ? '#${_target(path)}'
      : '${basePath.replaceFirst(RegExp(r"/+$"), "")}${_target(path)}';
  VoidCallback subscribe(RouteListener listener) {
    _listeners.add(listener);
    return () => _listeners.remove(listener);
  }

  VoidCallback addGuard(NavigationGuard guard) {
    _guards.add(guard);
    return () => _guards.remove(guard);
  }

  void _notify(NavigationAction action) {
    final current = location;
    for (final f in _listeners.toList()) {
      if (_listeners.contains(f)) f(current, action);
    }
  }

  void _external() {
    final current = router!.routerDelegate.currentConfiguration;
    if (_closed || current.isEmpty) return;
    final state = router!.state;
    final uri = state.uri.toString();
    final oldDepth = _depth;
    final popped = current.matches.length < _depth;
    final expected = _pendingNative;
    _pendingNative = null;
    _depth = current.matches.length;
    if (location.toString() == uri &&
        (expected == uri ||
            oldDepth == 0 ||
            oldDepth == _depth && identical(state.extra, location.state)))
      return;
    if (oldDepth == _depth && current.last is ImperativeRouteMatch) {
      _attempt++;
      _entries[_position] = RouteLocation(
        uri,
        state: state.extra,
        key: location.key,
      );
      _notify(NavigationAction.replace);
      return;
    }
    _attempt++;
    final index = popped && _position > 0
        ? _entries.lastIndexWhere((e) => e.toString() == uri, _position - 1)
        : kIsWeb
        ? _entries.lastIndexWhere((e) => e.toString() == uri)
        : -1;
    if (index >= 0) {
      _position = index;
    } else {
      _entries.length = _position + 1;
      _entries.add(RouteLocation(uri, state: state.extra, key: _serial++));
      _position++;
    }
    _notify(index >= 0 ? NavigationAction.pop : NavigationAction.push);
  }

  Future<bool> navigate(
    String path, {
    bool replace = false,
    Object? state,
    bool preserveQuery = false,
    bool preserveHash = false,
  }) async {
    if (_closed) throw StateError('Navigation history disposed');
    final id = ++_attempt;
    var target = _target(
      path,
      preserveQuery: preserveQuery,
      preserveHash: preserveHash,
    );
    final visited = <String>{};
    while (visited.add(target)) {
      final next = RouteLocation(
        target,
        state: state,
        key: replace ? location.key : _serial,
      );
      GuardDecision? decision;
      for (final guard in _guards.toList()) {
        decision = await guard(next, location);
        if (id != _attempt || _closed) return false;
        if (decision != null) break;
      }
      if (decision != null) {
        if (decision.path == null) return false;
        target = _target(decision.path!);
        replace = decision.replace ?? replace;
        state = null;
        continue;
      }
      if (replace) {
        _entries[_position] = next;
      } else {
        _entries.length = _position + 1;
        _entries.add(next);
        _position++;
        _serial++;
      }
      if (router != null) _pendingNative = next.toString();
      if (replace) {
        router?.replace<void>(target, extra: state);
      } else if (!kIsWeb &&
          router != null &&
          router!.routerDelegate.currentConfiguration.isNotEmpty) {
        unawaited(router!.push<void>(target, extra: state));
      } else {
        router?.go(target, extra: state);
      }
      _notify(replace ? NavigationAction.replace : NavigationAction.push);
      return true;
    }
    throw StateError('Circular navigation redirect');
  }

  Future<bool> navigateTo(
    String name, {
    RouteParams params = const {},
    QueryParams query = const {},
    bool replace = false,
    Object? state,
  }) => navigate(
    generatePath(name, params: params, query: query),
    replace: replace,
    state: state,
  );
  Future<bool> setQuery(QueryParams query, {bool replace = false}) => navigate(
    location.pathname + stringifyQuery(query) + location.hash,
    replace: replace,
    state: location.state,
  );
  Future<bool> setQueryParam(
    String key,
    String? value, {
    bool replace = false,
  }) {
    final query = {...location.query};
    if (value == null) {
      query.remove(key);
    } else {
      query[key] = [value];
    }
    return setQuery(query, replace: replace);
  }

  Future<bool> setHash(String hash, {bool replace = false}) => navigate(
    location.pathname +
        location.search +
        (hash.isEmpty || hash.startsWith('#') ? hash : '#$hash'),
    replace: replace,
    state: location.state,
  );
  void go(int delta) {
    final next = _position + delta;
    if (_closed || delta == 0 || next < 0 || next >= _entries.length) return;
    _attempt++;
    _position = next;
    final native = router;
    if (native != null) {
      _pendingNative = location.toString();
      final matches = native.routerDelegate.currentConfiguration;
      if (!kIsWeb &&
          delta == -1 &&
          matches.isNotEmpty &&
          matches.last is ImperativeRouteMatch &&
          native.canPop()) {
        native.pop();
      } else if (!kIsWeb && delta == 1 && matches.isNotEmpty) {
        unawaited(
          native.push<void>(location.toString(), extra: location.state),
        );
      } else {
        native.go(location.toString(), extra: location.state);
      }
    }
    _notify(NavigationAction.pop);
  }

  void back() => go(-1);
  void forward() => go(1);
  void destroy() {
    _closed = true;
    _attempt++;
    router?.routerDelegate.removeListener(_external);
    _guards.clear();
    _listeners.clear();
  }
}

/// One-shot query state that survives replacing the URL and revisiting entries.
class ConsumedSearchParam extends ValueNotifier<String> {
  ConsumedSearchParam(this.router, this.name)
    : super(router.location.param(name) ?? '');
  final NavigationHistory router;
  final String name;
  final _values = <int?, String>{};
  VoidCallback? _stop;
  void connect() {
    if (_stop != null) return;
    _stop = router.subscribe((location, _) => _sync(location));
    _sync(router.location);
  }

  void _sync(RouteLocation location) {
    final next = location.param(name);
    if (next == null) {
      value = _values.putIfAbsent(location.key, () => value);
      return;
    }
    _values[location.key] = next;
    value = next;
    unawaited(router.setQueryParam(name, null, replace: true));
  }

  void set(String next) {
    _values[router.location.key] = next;
    value = next;
  }

  void disconnect() {
    _stop?.call();
    _stop = null;
  }

  @override
  void dispose() {
    disconnect();
    super.dispose();
  }
}

enum RouteAuthStatus { loading, authenticated, unauthenticated, unavailable }

typedef RequestRejection = ({String method, bool sentCredentials});

/// Wait for session resolution before redirecting an unauthenticated GET.
/// A signed-in rejection, a write failure or a rejection on login is unrelated.
VoidCallback redirectSignedOutRejections(
  NavigationHistory history, {
  required Stream<RequestRejection> errors,
  required ValueListenable<RouteAuthStatus> session,
  String login = '/login',
}) {
  bool pending = false, redirected = false;
  void settle() {
    if (!pending || session.value == RouteAuthStatus.loading) return;
    pending = false;
    if (session.value != RouteAuthStatus.unauthenticated || redirected) return;
    redirected = true;
    unawaited(
      history.navigate(login, replace: true, state: {'from': history.location}),
    );
  }

  final stop = history.subscribe((_, _) {
    pending = false;
    redirected = false;
  });
  final subscription = errors.listen((request) {
    if (request.method != 'GET' ||
        request.sentCredentials ||
        redirected ||
        matchRoutePattern(
              RouteLocation(login).pathname,
              history.location.pathname,
            ) !=
            null)
      return;
    pending = true;
    settle();
  });
  session.addListener(settle);
  return () {
    stop();
    session.removeListener(settle);
    unawaited(subscription.cancel());
  };
}

String normalizePath(String path) {
  final trimmed = path.replaceFirst(RegExp(r'/+$'), '');
  return trimmed.isEmpty ? '/' : trimmed;
}

String resolvePath(String to, String fromPathname) =>
    to.startsWith('/') ? to : Uri.parse(fromPathname).resolve(to).toString();

bool followRouterLink(
  NavigationHistory history,
  String to, {
  Uri? origin,
  bool modified = false,
  bool primary = true,
  bool prevented = false,
  String? target,
  bool? replace,
  Object? state,
}) {
  if (modified ||
      !primary ||
      prevented ||
      (target != null && target.isNotEmpty && target != '_self'))
    return false;
  final path = resolveLinkPath(to, origin: origin);
  if (path == null) return false;
  unawaited(
    history.navigate(
      path,
      replace:
          replace ??
          history.location.toString() == RouteLocation(path).toString(),
      state: state,
    ),
  );
  return true;
}
