part of 'query.dart';

typedef _RecentPage = ({
  String viewer,
  QueryKey key,
  Future<void> Function() reload,
  void Function(String) remove,
});

/// Viewer-scoped list and detail queries. Successful deletes are applied
/// immediately, including to late reads from eventually consistent replicas.
class QueryResource<T extends Object> {
  QueryResource({
    required this.name,
    required String path,
    required this.client,
    required this.http,
    required this.id,
    required this.readOne,
    required this.readList,
    this.updateMethod = HttpMethod.put,
  }) : base = path.replaceFirst(RegExp(r'/+$'), '') {
    if (updateMethod != HttpMethod.put && updateMethod != HttpMethod.patch)
      throw ArgumentError.value(updateMethod);
  }
  final String name, base;
  final QueryClient client;
  final HttpProvider Function() http;
  final String? Function(T) id;
  final T? Function(Object?) readOne;
  final List<T> Function(Object?) readList;
  final HttpMethod updateMethod;
  final _recent = <String, _RecentPage>{};
  final _removed = <String, Set<String>>{};
  String _one(String identifier) {
    if (identifier.isEmpty) throw ArgumentError('A record ID is required');
    return '$base/${Uri.encodeComponent(identifier)}';
  }

  QueryKey _detail(String viewer, String identifier) => [
    name,
    viewer,
    'detail',
    identifier,
  ];
  bool _hidden(String viewer, String? identifier) =>
      _removed[viewer]?.contains(identifier) ?? false;
  QueryOptions<P> _track<P>(
    String viewer,
    QueryOptions<P> options,
    P Function(P, String)? remove,
  ) {
    final hash = hashQueryKey(options.key);
    _recent.remove(hash);
    _recent[hash] = (
      viewer: viewer,
      key: options.key,
      reload: () async {
        try {
          await client.fetch(options);
        } catch (_) {
          // The query state exposes the error. A failed refresh must not fail the write.
        }
      },
      remove: (identifier) {
        if (remove == null) return;
        final state = client.getState<P>(options.key);
        if (state.updatedAt != null)
          client.set<P>(options.key, remove(state.data as P, identifier));
      },
    );
    if (_recent.length > 4) _recent.remove(_recent.keys.first);
    return options;
  }

  QueryOptions<List<T>> list(
    String viewer, [
    Map<String, Object?> params = const {},
  ]) {
    final filters = Map<String, Object?>.unmodifiable(params);
    List<T> normalize(List<T> rows) {
      final seen = <String>{};
      return rows.where((row) {
        final key = id(row);
        return key == null || (!_hidden(viewer, key) && seen.add(key));
      }).toList();
    }

    return _track<List<T>>(
      viewer,
      QueryOptions(
        [name, viewer, 'list', filters],
        (signal) async => readList(
          (await http().json(
            RequestConfig(
              HttpMethod.get,
              base,
              params: filters,
              cancellation: signal,
            ),
          )).data,
        ),
        principal: viewer,
        keepPreviousData: true,
        normalizeData: normalize,
      ),
      (rows, key) => rows.where((row) => id(row) != key).toList(),
    );
  }

  QueryOptions<P> listPage<P>(
    String viewer,
    Map<String, Object?> params,
    P Function(Object?) readPage, {
    String? path,
    P Function(P, String)? removeFromPage,
  }) {
    final route = path ?? base;
    final filters = Map<String, Object?>.unmodifiable(params);
    return _track<P>(
      viewer,
      QueryOptions<P>(
        [name, viewer, 'list', 'page', route, filters],
        (signal) async {
          var page = readPage(
            (await http().json(
              RequestConfig(
                HttpMethod.get,
                route,
                params: filters,
                cancellation: signal,
              ),
            )).data,
          );
          if (removeFromPage != null) {
            for (final key in _removed[viewer] ?? const <String>{}) {
              page = removeFromPage(page, key);
            }
          }
          return page;
        },
        principal: viewer,
        keepPreviousData: true,
      ),
      removeFromPage,
    );
  }

  QueryOptions<T?>? detail(String viewer, String? identifier) {
    if (identifier == null || identifier.isEmpty) return null;
    return QueryOptions<T?>(_detail(viewer, identifier), (signal) async {
      if (_hidden(viewer, identifier)) return null;
      try {
        final response = await http().json(
          RequestConfig(HttpMethod.get, _one(identifier), cancellation: signal),
        );
        return _hidden(viewer, identifier) ? null : readOne(response.data);
      } on HttpError catch (error) {
        if (error.status == 404) return null;
        rethrow;
      }
    }, principal: viewer);
  }

  Future<void> refresh(String viewer) async {
    client.invalidate([name, viewer, 'list']);
    await Future.wait(
      _recent.values.where((page) => page.viewer == viewer).toList().map((
        page,
      ) async {
        final pending = client.getState<Object?>(page.key).isFetching;
        await page.reload();
        if (pending) {
          client.invalidate(page.key);
          await page.reload();
        }
      }),
    );
  }

  Future<T> _save(
    String viewer,
    RequestConfig request, {
    bool created = false,
  }) async {
    final row = readOne((await http().json(request)).data);
    if (row == null) throw StateError('No record in response');
    final key = id(row);
    if (key != null) {
      if (created) _removed[viewer]?.remove(key);
      if (!_hidden(viewer, key)) client.set<T?>(_detail(viewer, key), row);
    }
    await refresh(viewer);
    return row;
  }

  Future<T> create(String viewer, Object input) => _save(
    viewer,
    RequestConfig(HttpMethod.post, base, data: input),
    created: true,
  );
  Future<T> update(String viewer, String identifier, Object input) =>
      _save(viewer, RequestConfig(updateMethod, _one(identifier), data: input));
  Future<T> toggle(String viewer, String identifier, String action, bool on) =>
      _save(
        viewer,
        RequestConfig(
          on ? HttpMethod.post : HttpMethod.delete,
          '${_one(identifier)}/${action.replaceFirst(RegExp(r"^/+"), "")}',
        ),
      );
  Future<void> remove(String viewer, String identifier) async {
    await http().request(RequestConfig(HttpMethod.delete, _one(identifier)));
    (_removed[viewer] ??= <String>{}).add(identifier);
    client.set<T?>(_detail(viewer, identifier), null);
    for (final page in _recent.values.toList()) {
      if (page.viewer == viewer) page.remove(identifier);
    }
    await refresh(viewer);
  }
}
