import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

import 'routes.dart';

class ListRouteFilter {
  const ListRouteFilter({this.query, this.param, this.defaultValue});
  final String? query, param, defaultValue;
}

class ListRouteSelection {
  const ListRouteSelection(
    this.path, {
    this.query = const {},
    this.requiresAuth = false,
  });
  final String path;
  final QueryParams query;
  final bool requiresAuth;
}

typedef ListAuth = ({RouteAuthStatus status, String redirectTo});
const _maxSafe = 9007199254740991;
Never _error(
  String key,
  String fallback, [
  Map<String, Object?> values = const {},
]) => throw I18nError(
  'routing.listRoute.error.$key',
  fallback: fallback,
  values: values,
);

/// Snapshot of one URL. Use a fresh snapshot after navigation.
class ListRoute {
  ListRoute(
    this.history, {
    this.pageSize = 20,
    this.pageParam = 'page',
    String? path,
    this.filtersConfig = const {},
    this.selections = const {},
    String? defaultSelection,
    RouteParams routeParams = const {},
    ListAuth? auth,
  }) : location = history.location {
    if (pageSize < 1 || pageSize > _maxSafe)
      _error('pageSize', 'Page size must be a positive safe integer');
    final raw = location.param(pageParam) ?? '';
    final parsed = RegExp(r'^[1-9]\d*$').hasMatch(raw)
        ? int.tryParse(raw)
        : null;
    page = parsed != null && _valid(parsed) ? parsed : 1;
    String? chosen;
    var specificity = -1;
    for (final entry in selections.entries) {
      final candidate = entry.value;
      if (matchRoutePattern(candidate.path, location.pathname) == null)
        continue;
      if (!candidate.query.entries.every(
        (e) => listEquals(location.query[e.key] ?? const <String>[], e.value),
      ))
        continue;
      if (candidate.query.length > specificity ||
          (candidate.query.length == specificity &&
              entry.key == defaultSelection)) {
        chosen = entry.key;
        specificity = candidate.query.length;
      }
    }
    selection = chosen ?? defaultSelection;
    _pattern = selections[chosen]?.path ?? path;
    params = Map.unmodifiable({
      ...?_pattern == null
          ? null
          : matchRoutePattern(_pattern, location.pathname)?.params,
      ...routeParams,
    });
    filters = Map.unmodifiable({
      for (final MapEntry(key: key, value: f) in filtersConfig.entries)
        key:
            params[f.param] ??
            (f.query != null || f.param == null
                ? location.param(f.query ?? key)
                : null) ??
            f.defaultValue,
    });
    final protected = selections[selection]?.requiresAuth == true;
    if (protected && auth == null)
      _error(
        'authRequired',
        'Protected selections require authentication state and a redirect',
      );
    status = protected ? auth!.status : RouteAuthStatus.authenticated;
    redirectTo = status == RouteAuthStatus.unauthenticated
        ? auth?.redirectTo
        : null;
  }
  final NavigationHistory history;
  final RouteLocation location;
  final int pageSize;
  final String pageParam;
  final Map<String, ListRouteFilter> filtersConfig;
  final Map<String, ListRouteSelection> selections;
  late final int page;
  late final String? selection, _pattern, redirectTo;
  late final RouteParams params;
  late final Map<String, String?> filters;
  late final RouteAuthStatus status;
  bool get canLoad => status == RouteAuthStatus.authenticated;
  int get offset => (page - 1) * pageSize;
  bool _valid(int n) => n > 0 && n <= _maxSafe && n - 1 <= _maxSafe ~/ pageSize;
  Future<bool> redirect() async {
    if (redirectTo == null || redirectTo == location.toString()) return false;
    return history.navigate(
      redirectTo!,
      replace: true,
      state: {'returnTo': location.toString()},
    );
  }

  String href({
    int? page,
    String? selection,
    RouteParams? params,
    Map<String, String?> filters = const {},
  }) {
    final query = {...location.query};
    final nextParams = {...this.params, ...?params};
    var path = location.pathname;
    var pattern = _pattern;
    var changePath = selection != null || params != null;
    var resetPage = changePath;
    if (selection != null) {
      final target = selections[selection];
      if (target == null)
        _error('unknownSelection', 'Unknown selection "{{selection}}"', {
          'selection': selection,
        });
      for (final config in selections.values) {
        for (final key in config.query.keys) {
          query.remove(key);
        }
      }
      query.addAll(target.query);
      pattern = target.path;
    }
    for (final MapEntry(key: key, value: value) in filters.entries) {
      final filter = filtersConfig[key];
      if (filter == null)
        _error('unknownFilter', 'Unknown filter "{{filter}}"', {'filter': key});
      resetPage |= this.filters[key] != value;
      final param = filter.param;
      if (param != null && this.params.containsKey(param)) {
        if (value == null)
          _error(
            'pathFilterRemoved',
            'Path filter "{{filter}}" cannot be removed',
            {'filter': key},
          );
        nextParams[param] = value;
        changePath = true;
        if (filter.query != null) query.remove(filter.query);
      } else {
        if (param != null && filter.query == null)
          _error('pathFilterParam', 'Missing path parameter "{{param}}"', {
            'filter': key,
            'param': param,
          });
        final name = filter.query ?? key;
        query.remove(name);
        if (value != null && value != filter.defaultValue)
          query[name] = [value];
      }
    }
    if (changePath) {
      if (pattern == null)
        _error(
          'pathPattern',
          'Changing path parameters requires a path pattern',
        );
      path = generateRoutePath(pattern, nextParams);
    }
    final next = page ?? (resetPage ? 1 : this.page);
    if (!_valid(next)) _error('page', 'Page must be a positive safe integer');
    query.remove(pageParam);
    if (next != 1) query[pageParam] = ['$next'];
    return path + stringifyQuery(query) + location.hash;
  }

  Future<bool> navigate({
    int? page,
    String? selection,
    RouteParams? params,
    Map<String, String?> filters = const {},
    bool replace = false,
  }) => history.navigate(
    href(page: page, selection: selection, params: params, filters: filters),
    replace: replace,
    state: location.state,
  );
  Future<bool> setPage(int value) => navigate(page: value);
  Future<bool> setFilters(Map<String, String?> patch) =>
      navigate(filters: patch);
  Future<bool> select(String name) => navigate(selection: name);
}
