import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'presentation.dart';
import 'routes.dart';
import 'routing_widgets.dart';
import 'theme_controller.dart';

// ---------------------------------------------------------------------------
// SvelteKit routing helpers
// ---------------------------------------------------------------------------

const _pathParamLiterals = <String, String>{
  '%24': r'$',
  '%26': '&',
  '%2B': '+',
  '%2C': ',',
  '%3A': ':',
  '%3B': ';',
  '%3D': '=',
  '%40': '@',
};

final _pathLiteralPattern = RegExp(r'%(?:24|26|2B|2C|3A|3B|3D|40)');

String _encodePathParam(String value) => Uri.encodeComponent(value)
    .replaceAllMapped(
      _pathLiteralPattern,
      (m) => _pathParamLiterals[m[0]] ?? m[0]!,
    );

String _encodeRestSegments(String value) =>
    value.split('/').map(Uri.encodeComponent).join('/');

final _svelteRestSegment = RegExp(
  r'^\[{1,2}\.\.\.([\w-]+)(?:=[\w-]+)?\]{1,2}$',
);
final _svelteNamedSegment = RegExp(r'^\[{1,2}([\w-]+)(?:=[\w-]+)?\]{1,2}$');

({String name, bool optional, bool rest})? _parseSvelteSegment(String segment) {
  final rest = _svelteRestSegment.firstMatch(segment);
  if (rest != null) {
    return (name: rest[1]!, optional: segment.startsWith('[['), rest: true);
  }
  final named = _svelteNamedSegment.firstMatch(segment);
  if (named != null) {
    return (name: named[1]!, optional: segment.startsWith('[['), rest: false);
  }
  if (segment.startsWith(':')) {
    final optional = segment.endsWith('?');
    final name = optional
        ? segment.substring(1, segment.length - 1)
        : segment.substring(1);
    return (name: name, optional: optional, rest: false);
  }
  return null;
}

String _normalizeBasePath(String base) {
  final trimmed = base.trim();
  if (trimmed.isEmpty || trimmed == '/') return '';
  final collapsed = trimmed.replaceAll(RegExp(r'/+'), '/');
  final withLeading = collapsed.startsWith('/') ? collapsed : '/$collapsed';
  return withLeading.replaceFirst(RegExp(r'/+$'), '');
}

/// Builds a SvelteKit-compatible URL href from a route ID (`[id]`, `[[opt]]`,
/// `[...rest]`, `[[...rest]]`, `[id=int]`), optional [params], [query], and
/// normalized [base] path.
String routeHref(
  String path, {
  Map<String, String?> params = const {},
  QueryParams query = const {},
  String base = '',
}) {
  final normalizedInput = path.startsWith('/') ? path : '/$path';
  final out = <String>[];
  final segments = normalizedInput.split('/');
  for (var i = 0; i < segments.length; i++) {
    final segment = segments[i];
    if (i == 0 && segment.isEmpty) {
      out.add('');
      continue;
    }
    if (segment.isEmpty) continue;
    final parsed = _parseSvelteSegment(segment);
    if (parsed == null) {
      out.add(segment);
      continue;
    }
    final value = params[parsed.name];
    if (value == null || value.isEmpty) {
      if (parsed.optional) continue;
      throw I18nError(
        'routing.error.missingParam',
        values: {'name': parsed.name, 'pattern': path},
        fallback: 'Missing param "{{name}}" for path "{{pattern}}"',
      );
    }
    out.add(parsed.rest ? _encodeRestSegments(value) : _encodePathParam(value));
  }
  final resolved = out.length <= 1 ? '/' : out.join('/');
  final normalizedBase = _normalizeBasePath(base);
  final fullPath = normalizedBase.isEmpty
      ? resolved
      : (resolved == '/' ? '$normalizedBase/' : '$normalizedBase$resolved');
  return fullPath + stringifyQuery(query);
}

// ---------------------------------------------------------------------------
// Next.js routing helpers
// ---------------------------------------------------------------------------

/// Request metadata inspected by a Next.js middleware guard.
class MiddlewareRequest {
  const MiddlewareRequest({
    required this.url,
    required this.pathname,
    this.cookies = const {},
    this.headers = const {},
  });

  final String url;
  final String pathname;
  final Map<String, String> cookies;
  final Map<String, String> headers;

  String? cookie(String name) => cookies[name];

  String? header(String name) {
    final lower = name.toLowerCase();
    for (final entry in headers.entries) {
      if (entry.key.toLowerCase() == lower) return entry.value;
    }
    return null;
  }
}

/// Outcome of a Next.js middleware guard evaluation.
enum MiddlewareAction { allow, redirect, rewrite }

/// Decision returned by [createMiddlewareGuard].
class MiddlewareResult {
  const MiddlewareResult.allow()
    : action = MiddlewareAction.allow,
      destination = null,
      statusCode = null;

  const MiddlewareResult.redirect(
    String this.destination, {
    this.statusCode = 307,
  }) : action = MiddlewareAction.redirect;

  const MiddlewareResult.rewrite(String this.destination)
    : action = MiddlewareAction.rewrite,
      statusCode = null;

  final MiddlewareAction action;
  final String? destination;
  final int? statusCode;

  bool get allowed => action == MiddlewareAction.allow;
  bool get shouldContinue => action == MiddlewareAction.allow;
  bool get isRedirect => action == MiddlewareAction.redirect;
  bool get isRewrite => action == MiddlewareAction.rewrite;
}

/// One matcher rule in a Next.js middleware guard chain.
class MiddlewareGuardRule {
  const MiddlewareGuardRule({required this.match, required this.check});

  /// Glob/matcher pattern (`*`, `:param`, `:path*`, or exact path).
  final String match;

  /// Returns a [MiddlewareResult], `true` (allow), `false` (redirect to `/`),
  /// or a `String` (redirect target).
  final FutureOr<Object?> Function(MiddlewareRequest request) check;
}

RegExp _compileMiddlewareMatcher(String match) {
  final buffer = StringBuffer('^');
  final segments = match.split('/');
  for (var i = 0; i < segments.length; i++) {
    final segment = segments[i];
    if (i > 0) buffer.write(r'\/');
    if (segment == '*') {
      buffer.write('.*');
    } else if (segment.startsWith(':') && segment.endsWith('*')) {
      buffer.write('.*');
    } else if (segment.startsWith(':')) {
      buffer.write('[^/]+');
    } else if (segment.contains('*')) {
      final parts = segment.split('*').map(RegExp.escape).join('.*');
      buffer.write(parts);
    } else {
      buffer.write(RegExp.escape(segment));
    }
  }
  buffer.write(r'$');
  return RegExp(buffer.toString());
}

/// Creates a Next.js middleware guard evaluator supporting redirect, rewrite,
/// and allow outcomes across ordered matcher rules.
Future<MiddlewareResult> Function(MiddlewareRequest request)
createMiddlewareGuard(List<MiddlewareGuardRule> rules) {
  final compiled = [
    for (final rule in rules)
      (regex: _compileMiddlewareMatcher(rule.match), rule: rule),
  ];
  return (MiddlewareRequest request) async {
    for (final entry in compiled) {
      if (!entry.regex.hasMatch(request.pathname)) continue;
      final outcome = await entry.rule.check(request);
      if (outcome is MiddlewareResult) {
        if (!outcome.allowed) return outcome;
        continue;
      }
      if (outcome is String) {
        return MiddlewareResult.redirect(outcome);
      }
      if (outcome == false) {
        return const MiddlewareResult.redirect('/');
      }
    }
    return const MiddlewareResult.allow();
  };
}

final _nextOptionalCatchAll = RegExp(r'^\[\[\.\.\.([\w-]+)\]\]$');
final _nextCatchAll = RegExp(r'^\[\.\.\.([\w-]+)\]$');
final _nextDynamic = RegExp(r'^\[([\w-]+)\]$');

/// Interpolates a Next.js dynamic route [pattern] supporting `[id]`,
/// `[...slug]`, and `[[...slug]]` segments.
String dynamicPath(String pattern, [Map<String, Object?> params = const {}]) {
  final normalized = pattern.startsWith('/') ? pattern : '/$pattern';
  final segments = <String>[];
  for (final segment in normalized.split('/')) {
    if (segment.isEmpty) continue;
    final optCatch = _nextOptionalCatchAll.firstMatch(segment);
    if (optCatch != null) {
      final key = optCatch[1]!;
      final raw = params[key];
      final values = _normalizeCatchAllInput(raw);
      if (values.isNotEmpty) {
        segments.add(values.map(Uri.encodeComponent).join('/'));
      }
      continue;
    }
    final reqCatch = _nextCatchAll.firstMatch(segment);
    if (reqCatch != null) {
      final key = reqCatch[1]!;
      final values = _normalizeCatchAllInput(params[key]);
      if (values.isEmpty) {
        throw I18nError(
          'routing.error.missingParam',
          values: {'name': key, 'pattern': pattern},
          fallback: 'Missing param "{{name}}" for path "{{pattern}}"',
        );
      }
      segments.add(values.map(Uri.encodeComponent).join('/'));
      continue;
    }
    final single = _nextDynamic.firstMatch(segment);
    if (single != null) {
      final key = single[1]!;
      final raw = params[key];
      final value = switch (raw) {
        null => '',
        Iterable<Object?> list => list.isEmpty ? '' : list.first.toString(),
        _ => raw.toString(),
      };
      if (value.isEmpty) {
        throw I18nError(
          'routing.error.missingParam',
          values: {'name': key, 'pattern': pattern},
          fallback: 'Missing param "{{name}}" for path "{{pattern}}"',
        );
      }
      segments.add(_encodePathParam(value));
      continue;
    }
    segments.add(segment);
  }
  return segments.isEmpty ? '/' : '/${segments.join('/')}';
}

List<String> _normalizeCatchAllInput(Object? raw) {
  if (raw == null) return const [];
  if (raw is Iterable) {
    return [
      for (final item in raw)
        if (item != null && item.toString().isNotEmpty) item.toString(),
    ];
  }
  final text = raw.toString();
  if (text.isEmpty) return const [];
  return text.split('/').where((s) => s.isNotEmpty).toList();
}

/// Extracts decoded catch-all segments from [pathname] matching a Next.js
/// `[...slug]` or `[[...slug]]` [pattern]. Returns an empty list if unmatched
/// or if an optional catch-all has no segments.
List<String> parseCatchAllParams(String pattern, String pathname) {
  final cleanPath = pathname.split('?').first.split('#').first;
  final patternParts = pattern.split('/').where((s) => s.isNotEmpty).toList();
  final buffer = StringBuffer('^');
  var catchAllGroup = -1;
  var groupIndex = 0;

  for (final part in patternParts) {
    if (_nextOptionalCatchAll.hasMatch(part)) {
      groupIndex++;
      catchAllGroup = groupIndex;
      buffer.write('(?:/(.*))?');
    } else if (_nextCatchAll.hasMatch(part)) {
      groupIndex++;
      catchAllGroup = groupIndex;
      buffer.write('/(.+)');
    } else if (_nextDynamic.hasMatch(part)) {
      groupIndex++;
      buffer.write('/([^/]+)');
    } else {
      buffer.write('/${RegExp.escape(part)}');
    }
  }
  buffer.write(r'/*$');
  if (catchAllGroup < 0) return const [];
  final match = RegExp(buffer.toString()).firstMatch(cleanPath);
  if (match == null) return const [];
  final captured = match.group(catchAllGroup);
  if (captured == null || captured.isEmpty) return const [];
  return captured
      .split('/')
      .where((s) => s.isNotEmpty)
      .map(decodeParam)
      .toList();
}

/// Assembles a Next.js link href from [to], optional route [params] (supporting
/// both `[id]`/`[...slug]`/`[[...slug]]` and `:param` syntax), [query], and
/// [hash].
String createLinkHref(
  String to, {
  Map<String, Object?> params = const {},
  QueryParams query = const {},
  String? hash,
}) {
  var href = to;
  if (params.isNotEmpty) {
    if (to.contains('[')) {
      href = dynamicPath(to, params);
    } else if (to.contains(':') || to.contains('*')) {
      href = generateRoutePath(to, {
        for (final entry in params.entries)
          if (entry.value != null) entry.key: entry.value.toString(),
      });
    }
  }
  if (query.isNotEmpty) {
    final qs = stringifyQuery(query);
    if (qs.isNotEmpty) {
      href += href.contains('?') ? '&${qs.substring(1)}' : qs;
    }
  }
  if (hash != null && hash.isNotEmpty) {
    href += hash.startsWith('#') ? hash : '#$hash';
  }
  return href;
}

// ---------------------------------------------------------------------------
// React Navigation helpers
// ---------------------------------------------------------------------------

/// Screen-to-path linking map used by React Navigation bridges.
class LinkingConfig {
  const LinkingConfig({required this.screens, this.prefixes = const []});

  final Map<String, String> screens;
  final List<String> prefixes;
}

/// Matched screen name and extracted route params.
typedef ScreenResolution = ({String screen, RouteParams params});

String _stripLinkingPrefix(LinkingConfig config, String rawPath) {
  var value = rawPath;
  for (final prefix in config.prefixes) {
    if (prefix.isNotEmpty && value.startsWith(prefix)) {
      value = value.substring(prefix.length);
      break;
    }
  }
  final clean = value.split('?').first.split('#').first;
  if (clean.isEmpty) return '/';
  return clean.startsWith('/') ? clean : '/$clean';
}

/// Resolves a React Navigation screen name and params from a URL [path].
ScreenResolution? resolveScreenFromPath(
  LinkingConfig linkingConfig,
  String path,
) {
  final pathname = _stripLinkingPrefix(linkingConfig, path);
  for (final entry in linkingConfig.screens.entries) {
    final match = matchRoutePattern(entry.value, pathname, exact: true);
    if (match != null) {
      return (screen: entry.key, params: match.params);
    }
  }
  return null;
}

/// Resolves a URL path from a React Navigation [screenName] and optional
/// [params] using [linkingConfig].
String resolvePathFromScreen(
  LinkingConfig linkingConfig,
  String screenName, [
  Map<String, Object?>? params,
]) {
  final pattern = linkingConfig.screens[screenName];
  if (pattern == null) return '/';
  final routeParams = <String, String>{
    if (params != null)
      for (final entry in params.entries)
        if (entry.value != null) entry.key: entry.value.toString(),
  };
  return generateRoutePath(pattern, routeParams);
}

/// Classification of a React Navigation stack transition.
enum RouteChangeType { push, replace, pop, reset, none }

/// One navigator level on the path to the focused route.
class NavigatorStackSnapshot {
  const NavigatorStackSnapshot({
    required this.keys,
    required this.focusedIndex,
  });

  final List<String?> keys;
  final int focusedIndex;
}

/// Snapshot of a navigator state tree used to classify route transitions.
class NavigationSnapshot {
  const NavigationSnapshot({
    required this.focusedKey,
    required this.stacks,
    required this.routeKeys,
  });

  factory NavigationSnapshot.fromRoutes(
    List<String> keys, {
    int? focusedIndex,
  }) {
    final index = focusedIndex ?? (keys.isEmpty ? 0 : keys.length - 1);
    final focused = keys.isEmpty || index < 0 || index >= keys.length
        ? null
        : keys[index];
    return NavigationSnapshot(
      focusedKey: focused,
      stacks: [
        NavigatorStackSnapshot(
          keys: List<String?>.unmodifiable(keys),
          focusedIndex: index,
        ),
      ],
      routeKeys: Set<String>.unmodifiable(keys),
    );
  }

  final String? focusedKey;
  final List<NavigatorStackSnapshot> stacks;
  final Set<String> routeKeys;
}

bool _sameStack(NavigatorStackSnapshot a, NavigatorStackSnapshot b) {
  if (a.focusedIndex != b.focusedIndex || a.keys.length != b.keys.length) {
    return false;
  }
  for (var i = 0; i < a.keys.length; i++) {
    if (a.keys[i] != b.keys[i]) return false;
  }
  return true;
}

int? _firstChangedStackLevel(
  List<NavigatorStackSnapshot> previous,
  List<NavigatorStackSnapshot> next,
) {
  final depth = previous.length < next.length ? previous.length : next.length;
  for (var i = 0; i < depth; i++) {
    if (!_sameStack(previous[i], next[i])) return i;
  }
  return previous.length == next.length ? null : depth;
}

bool _replacedFocusedRoute(
  NavigatorStackSnapshot before,
  NavigatorStackSnapshot after,
) {
  if (before.keys.length != after.keys.length) return false;
  final focused = before.focusedIndex;
  if (focused < 0 || focused >= before.keys.length) return false;
  if (before.keys[focused] == after.keys[focused]) return false;
  for (var i = 0; i < before.keys.length; i++) {
    if (i != focused && before.keys[i] != after.keys[i]) return false;
  }
  return true;
}

/// Classifies the transition between two [NavigationSnapshot]s into `push`,
/// `replace`, `pop`, `reset`, or `none`.
RouteChangeType classifyRouteChange(
  NavigationSnapshot? prev,
  NavigationSnapshot? next,
) {
  if (prev == null && next == null) return RouteChangeType.none;
  if (prev == null || next == null) return RouteChangeType.push;

  final level = _firstChangedStackLevel(prev.stacks, next.stacks);
  if (prev.focusedKey == next.focusedKey && level == null) {
    return RouteChangeType.none;
  }
  if (prev.focusedKey == next.focusedKey) return RouteChangeType.push;
  if (next.focusedKey == null) return RouteChangeType.push;

  if (level != null && level == next.stacks.length) {
    return RouteChangeType.push;
  }
  if (prev.routeKeys.contains(next.focusedKey)) {
    return RouteChangeType.pop;
  }

  final before = level != null && level < prev.stacks.length
      ? prev.stacks[level]
      : null;
  final after = level != null && level < next.stacks.length
      ? next.stacks[level]
      : null;
  if (before != null && after != null) {
    if (_replacedFocusedRoute(before, after)) {
      return RouteChangeType.replace;
    }
    final hasAnyOverlap = after.keys.any(
      (k) => k != null && prev.routeKeys.contains(k),
    );
    if (before.keys.isNotEmpty && after.keys.isNotEmpty && !hasAnyOverlap) {
      return RouteChangeType.reset;
    }
  }
  return RouteChangeType.push;
}

/// Color slots of a React Navigation theme.
class NavigationThemeColors {
  const NavigationThemeColors({
    required this.primary,
    required this.background,
    required this.card,
    required this.text,
    required this.border,
    required this.notification,
  });

  final Color primary;
  final Color background;
  final Color card;
  final Color text;
  final Color border;
  final Color notification;

  @override
  bool operator ==(Object other) =>
      other is NavigationThemeColors &&
      other.primary == primary &&
      other.background == background &&
      other.card == card &&
      other.text == text &&
      other.border == border &&
      other.notification == notification;

  @override
  int get hashCode =>
      Object.hash(primary, background, card, text, border, notification);
}

/// React Navigation theme structure derived from a Molecule theme.
class NavigationTheme {
  const NavigationTheme({required this.dark, required this.colors});

  final bool dark;
  final NavigationThemeColors colors;

  @override
  bool operator ==(Object other) =>
      other is NavigationTheme && other.dark == dark && other.colors == colors;

  @override
  int get hashCode => Object.hash(dark, colors);
}

/// Maps a [ThemeSpec], [MoleculeTheme], or [ThemeData] to a [NavigationTheme]:
/// `primary -> primary`, `background -> background`, `surface -> card`,
/// `text -> text`, `border -> border`, `error -> notification`.
NavigationTheme toNavigationTheme(Object theme) {
  if (theme is ThemeSpec) {
    return NavigationTheme(
      dark: theme.brightness == Brightness.dark,
      colors: NavigationThemeColors(
        primary: theme.color('primary'),
        background: theme.color('background'),
        card: theme.color('surface'),
        text: theme.color('text'),
        border: theme.color('border'),
        notification: theme.color('error'),
      ),
    );
  }
  if (theme is MoleculeTheme) {
    final spec =
        theme.spec ?? ThemeSpec.standard(Brightness.light, glass: theme.glass);
    return toNavigationTheme(spec);
  }
  if (theme is ThemeData) {
    final ext = theme.extension<MoleculeTheme>();
    if (ext?.spec != null) {
      return toNavigationTheme(ext!.spec!);
    }
    final scheme = theme.colorScheme;
    return NavigationTheme(
      dark: scheme.brightness == Brightness.dark,
      colors: NavigationThemeColors(
        primary: scheme.primary,
        background: theme.scaffoldBackgroundColor,
        card: scheme.surface,
        text: scheme.onSurface,
        border: scheme.outline,
        notification: scheme.error,
      ),
    );
  }
  throw ArgumentError.value(
    theme,
    'theme',
    'Expected ThemeSpec, MoleculeTheme, or ThemeData',
  );
}

/// Reactive widget that builds descendants with a [NavigationTheme] synced to
/// [controller], a bonded [themeBond] [ThemeController], or ambient [Theme].
class NavigationThemeBuilder extends StatelessWidget {
  const NavigationThemeBuilder({
    super.key,
    required this.builder,
    this.controller,
  });

  final Widget Function(BuildContext context, NavigationTheme theme) builder;
  final ThemeController? controller;

  @override
  Widget build(BuildContext context) {
    final bonded = get(themeBond);
    final activeController =
        controller ?? (bonded is ThemeController ? bonded : null);
    if (activeController != null) {
      return ListenableBuilder(
        listenable: activeController,
        builder: (context, _) =>
            builder(context, toNavigationTheme(activeController.getTheme())),
      );
    }
    return builder(context, toNavigationTheme(Theme.of(context)));
  }
}

// ---------------------------------------------------------------------------
// Framework Router Adapter Factories (Angular / React / Solid / Vue / Next /
// SvelteKit / React Navigation)
// ---------------------------------------------------------------------------

/// Supported upstream routing bond families.
enum RouterFramework {
  angularRouter,
  next,
  reactNavigation,
  reactRouter,
  solidRouter,
  sveltekit,
  vueRouter,
}

/// Recorded viewport scroll coordinates for a history entry.
class RouteScrollPosition {
  const RouteScrollPosition({this.x = 0, this.y = 0});

  final double x;
  final double y;

  @override
  bool operator ==(Object other) =>
      other is RouteScrollPosition && other.x == x && other.y == y;

  @override
  int get hashCode => Object.hash(x, y);
}

/// Tracks per-entry scroll positions for history pop restoration and resets to
/// top on fresh push navigations.
class ScrollRestorationStore {
  final _positions = <int, RouteScrollPosition>{};

  void save(int? locationKey, RouteScrollPosition position) {
    if (locationKey == null) return;
    _positions[locationKey] = position;
  }

  RouteScrollPosition resolveFor(
    RouteLocation location,
    NavigationAction? action,
  ) {
    if (action == NavigationAction.pop && location.key != null) {
      return _positions[location.key!] ?? const RouteScrollPosition();
    }
    return const RouteScrollPosition();
  }

  RouteScrollPosition? saved(int? locationKey) =>
      locationKey == null ? null : _positions[locationKey];

  void clear() => _positions.clear();
}

/// Unified framework router adapter backed by [AppRouter] and
/// [NavigationHistory], adding base-path normalization, guard registration,
/// scroll restoration, reactive query-string sync, and optional linking.
class NativeRouterProvider {
  NativeRouterProvider._({
    required this.framework,
    required this.router,
    required this.scrollRestorationEnabled,
    this.linking,
    required List<VoidCallback> guardDisposers,
  }) : _guardDisposers = guardDisposers,
       query = ValueNotifier<QueryParams>(
         Map<String, List<String>>.unmodifiable(router.location.query),
       ) {
    _routeUnsubscribe = router.subscribe((location, action) {
      _lastRestoredScroll = scrollRestorationEnabled
          ? scrollRestoration.resolveFor(location, action)
          : const RouteScrollPosition();
      query.value = Map<String, List<String>>.unmodifiable(location.query);
    });
  }

  final RouterFramework framework;
  final AppRouter router;
  final bool scrollRestorationEnabled;
  final LinkingConfig? linking;
  final ScrollRestorationStore scrollRestoration = ScrollRestorationStore();
  final ValueNotifier<QueryParams> query;
  final List<VoidCallback> _guardDisposers;
  VoidCallback? _routeUnsubscribe;
  RouteScrollPosition _lastRestoredScroll = const RouteScrollPosition();
  bool _disposed = false;

  RouteLocation get location => router.location;
  RouteParams get params => router.params;
  String get basePath => router.basePath;
  bool get hashMode => router.hashMode;
  RouteScrollPosition get restoredScroll => _lastRestoredScroll;

  void recordScroll(double x, double y) {
    if (!scrollRestorationEnabled) return;
    scrollRestoration.save(
      router.location.key,
      RouteScrollPosition(x: x, y: y),
    );
  }

  RouteScrollPosition restoreScroll() {
    if (!scrollRestorationEnabled) return const RouteScrollPosition();
    return scrollRestoration.resolveFor(router.location, router.lastAction);
  }

  VoidCallback addGuard(NavigationGuard guard) {
    final disposeGuard = router.addGuard(guard);
    _guardDisposers.add(disposeGuard);
    return disposeGuard;
  }

  Future<bool> navigate(
    String path, {
    bool replace = false,
    Object? state,
    bool preserveQuery = false,
    bool preserveHash = false,
  }) => router.navigate(
    _stripBasePath(path),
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
  }) => router.navigateTo(
    name,
    params: params,
    query: query,
    replace: replace,
    state: state,
  );

  Future<bool> syncQuery(QueryParams nextQuery, {bool replace = true}) =>
      router.setQuery(nextQuery, replace: replace);

  Future<bool> setQueryParam(
    String key,
    String? value, {
    bool replace = true,
  }) => router.setQueryParam(key, value, replace: replace);

  String createHref(String path) => router.createHref(_stripBasePath(path));

  ScreenResolution? resolveScreen([String? path]) => linking == null
      ? null
      : resolveScreenFromPath(linking!, path ?? router.location.pathname);

  void go(int delta) => router.go(delta);
  void back() => router.back();
  void forward() => router.forward();

  String _stripBasePath(String path) {
    final base = _normalizeBasePath(basePath);
    if (base.isEmpty) return path;
    if (path == base) return '/';
    if (path.startsWith('$base/')) {
      return path.substring(base.length);
    }
    if (path.startsWith('$base?') || path.startsWith('$base#')) {
      return '/${path.substring(base.length)}';
    }
    return path;
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _routeUnsubscribe?.call();
    _routeUnsubscribe = null;
    for (final stop in _guardDisposers) {
      stop();
    }
    _guardDisposers.clear();
    scrollRestoration.clear();
    query.dispose();
    router.dispose();
  }
}

/// Creates a [NativeRouterProvider] for any upstream routing bond family,
/// backed by [AppRouter] (`routes.dart`).
NativeRouterProvider createNativeRouterProvider({
  required RouterFramework framework,
  List<String> initialEntries = const ['/'],
  List<RouteDefinition> routes = const [],
  List<NavigationGuard> guards = const [],
  String basePath = '',
  bool hashMode = false,
  bool scrollRestoration = true,
  LinkingConfig? linking,
  GoRouter? goRouter,
  bool bondGlobal = false,
}) {
  final normalizedBase = _normalizeBasePath(basePath);
  final appRouter = AppRouter(
    initialEntries: initialEntries,
    routes: routes,
    basePath: normalizedBase,
    hashMode: hashMode,
    router: goRouter,
  );
  final disposers = <VoidCallback>[
    for (final guard in guards) appRouter.addGuard(guard),
  ];
  if (bondGlobal) {
    appRouter.bondGlobal();
  }
  return NativeRouterProvider._(
    framework: framework,
    router: appRouter,
    scrollRestorationEnabled: scrollRestoration,
    linking: linking,
    guardDisposers: disposers,
  );
}

NativeRouterProvider createAngularRouterProvider({
  List<String> initialEntries = const ['/'],
  List<RouteDefinition> routes = const [],
  List<NavigationGuard> guards = const [],
  String basePath = '',
  bool hashMode = false,
  bool scrollRestoration = true,
  GoRouter? goRouter,
  bool bondGlobal = false,
}) => createNativeRouterProvider(
  framework: RouterFramework.angularRouter,
  initialEntries: initialEntries,
  routes: routes,
  guards: guards,
  basePath: basePath,
  hashMode: hashMode,
  scrollRestoration: scrollRestoration,
  goRouter: goRouter,
  bondGlobal: bondGlobal,
);

NativeRouterProvider createNextRouterProvider({
  List<String> initialEntries = const ['/'],
  List<RouteDefinition> routes = const [],
  List<NavigationGuard> guards = const [],
  String basePath = '',
  bool scrollRestoration = true,
  GoRouter? goRouter,
  bool bondGlobal = false,
}) => createNativeRouterProvider(
  framework: RouterFramework.next,
  initialEntries: initialEntries,
  routes: routes,
  guards: guards,
  basePath: basePath,
  scrollRestoration: scrollRestoration,
  goRouter: goRouter,
  bondGlobal: bondGlobal,
);

NativeRouterProvider createReactNavigationRouterProvider({
  required LinkingConfig linking,
  List<String> initialEntries = const ['/'],
  List<RouteDefinition> routes = const [],
  List<NavigationGuard> guards = const [],
  bool scrollRestoration = true,
  bool bondGlobal = false,
}) => createNativeRouterProvider(
  framework: RouterFramework.reactNavigation,
  initialEntries: initialEntries,
  routes: routes,
  guards: guards,
  scrollRestoration: scrollRestoration,
  linking: linking,
  bondGlobal: bondGlobal,
);

NativeRouterProvider createReactRouterProvider({
  List<String> initialEntries = const ['/'],
  List<RouteDefinition> routes = const [],
  List<NavigationGuard> guards = const [],
  String basePath = '',
  bool hashMode = false,
  bool scrollRestoration = true,
  GoRouter? goRouter,
  bool bondGlobal = false,
}) => createNativeRouterProvider(
  framework: RouterFramework.reactRouter,
  initialEntries: initialEntries,
  routes: routes,
  guards: guards,
  basePath: basePath,
  hashMode: hashMode,
  scrollRestoration: scrollRestoration,
  goRouter: goRouter,
  bondGlobal: bondGlobal,
);

NativeRouterProvider createSolidRouterProvider({
  List<String> initialEntries = const ['/'],
  List<RouteDefinition> routes = const [],
  List<NavigationGuard> guards = const [],
  String basePath = '',
  bool hashMode = false,
  bool scrollRestoration = true,
  GoRouter? goRouter,
  bool bondGlobal = false,
}) => createNativeRouterProvider(
  framework: RouterFramework.solidRouter,
  initialEntries: initialEntries,
  routes: routes,
  guards: guards,
  basePath: basePath,
  hashMode: hashMode,
  scrollRestoration: scrollRestoration,
  goRouter: goRouter,
  bondGlobal: bondGlobal,
);

NativeRouterProvider createSvelteKitRouterProvider({
  List<String> initialEntries = const ['/'],
  List<RouteDefinition> routes = const [],
  List<NavigationGuard> guards = const [],
  String basePath = '',
  bool scrollRestoration = true,
  GoRouter? goRouter,
  bool bondGlobal = false,
}) => createNativeRouterProvider(
  framework: RouterFramework.sveltekit,
  initialEntries: initialEntries,
  routes: routes,
  guards: guards,
  basePath: basePath,
  scrollRestoration: scrollRestoration,
  goRouter: goRouter,
  bondGlobal: bondGlobal,
);

NativeRouterProvider createVueRouterProvider({
  List<String> initialEntries = const ['/'],
  List<RouteDefinition> routes = const [],
  List<NavigationGuard> guards = const [],
  String basePath = '',
  bool hashMode = false,
  bool scrollRestoration = true,
  GoRouter? goRouter,
  bool bondGlobal = false,
}) => createNativeRouterProvider(
  framework: RouterFramework.vueRouter,
  initialEntries: initialEntries,
  routes: routes,
  guards: guards,
  basePath: basePath,
  hashMode: hashMode,
  scrollRestoration: scrollRestoration,
  goRouter: goRouter,
  bondGlobal: bondGlobal,
);
