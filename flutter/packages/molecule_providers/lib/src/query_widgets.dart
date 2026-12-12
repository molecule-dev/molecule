import 'package:flutter/widgets.dart';
import 'package:molecule_http/molecule_http.dart' show HttpError;

import 'list_route.dart';
import 'query.dart';

typedef QueryPage = ({Map<String, String?> filters, int pageSize, int offset});
QueryOptions<T>? listQuery<T>(
  ListRoute route,
  String? viewer,
  QueryOptions<T> Function(String, QueryPage) read,
) {
  if (viewer == null || !route.canLoad) return null;
  return read(viewer, (
    filters: route.filters,
    pageSize: route.pageSize,
    offset: route.offset,
  ));
}

class QueryController<T> extends ValueNotifier<QueryState<T>> {
  QueryController(this.client, [QueryOptions<T>? options])
    : super(QueryState<T>()) {
    watch(options);
  }
  final QueryClient client;
  QueryOptions<T>? _options;
  VoidCallback? _stop;
  QueryState<T>? _previous;
  String? _lastKey;
  int _generation = 0;
  void watch(QueryOptions<T>? next) {
    if (next?.enabled == false) next = null;
    final old = _options;
    final hash = next == null ? null : hashQueryKey(next.key);
    if (next != null &&
        old != null &&
        hash == hashQueryKey(old.key) &&
        next.principal == old.principal &&
        next.keepPreviousData == old.keepPreviousData) {
      _options = next;
      return;
    }
    final generation = ++_generation;
    _stop?.call();
    _stop = null;
    _options = next;
    if (next == null ||
        old?.principal != next.principal ||
        !next.keepPreviousData) {
      _previous = null;
      _lastKey = null;
    }
    if (next == null) {
      value = QueryState<T>();
      return;
    }
    final active = next;
    final stop = client.subscribe(active, (state) {
      if (generation != _generation) return;
      if (state.updatedAt != null) {
        _previous = state;
        _lastKey = hash;
      }
      final previous = _previous;
      if (active.keepPreviousData &&
          previous != null &&
          hash != _lastKey &&
          (state.status == QueryStatus.loading ||
              state.status == QueryStatus.idle)) {
        value = QueryState<T>(
          data: previous.data,
          isFetching: state.isFetching,
          status: state.status,
          updatedAt: previous.updatedAt,
          isPreviousData: true,
        );
      } else {
        value = state;
      }
    });
    if (generation == _generation) {
      _stop = stop;
    } else {
      stop();
    }
  }

  void setData(T data) {
    final key = _options?.key;
    if (key != null) client.set<T>(key, data);
  }

  void update(T Function(T?) transform) {
    final key = _options?.key;
    if (key != null) setData(transform(client.get<T>(key)));
  }

  Future<QueryState<T>> refetch() async {
    final active = _options;
    if (active == null) return QueryState<T>();
    client.invalidate(active.key);
    try {
      await client.fetch(active);
    } catch (_) {
      // The result exposes the query error together with the last successful data.
    }
    return client.getState<T>(active.key);
  }

  @override
  void dispose() {
    _generation++;
    _stop?.call();
    super.dispose();
  }
}

class QueryContent<T> extends StatelessWidget {
  const QueryContent(
    this.query, {
    super.key,
    required this.builder,
    this.pending = const SizedBox.shrink(),
    this.missing,
    this.error,
    this.isEmpty,
    this.empty,
    this.recordKey,
    this.recordId,
  });
  final QueryState<T> query;
  final Widget Function(T data) builder;
  final Widget pending;
  final Widget? missing;
  final Widget Function(Object error)? error;
  final bool Function(T data)? isEmpty;
  final Widget Function(T data)? empty;
  final Key? recordKey;
  final Object? Function(T data)? recordId;
  @override
  Widget build(BuildContext context) {
    final data = query.data;
    if ((data == null &&
            query.status != QueryStatus.success &&
            query.updatedAt == null) ||
        (query.isPreviousData &&
            (recordId != null ||
                recordKey != null ||
                data == null ||
                isEmpty?.call(data) == true))) {
      if (query.status == QueryStatus.error) {
        final failure = query.error ?? StateError('Query failed');
        if (missing != null && failure is HttpError && failure.status == 404)
          return missing!;
        return error?.call(failure) ?? pending;
      }
      return pending;
    }
    if (data == null) return missing ?? const SizedBox.shrink();
    final id = recordId?.call(data);
    if (recordId != null && (id == null || id == '')) return pending;
    Widget body = isEmpty?.call(data) == true && empty != null
        ? empty!(data)
        : builder(data);
    if (id != null)
      body = KeyedSubtree(
        key: id is String
            ? ValueKey<String>(id)
            : id is int
            ? ValueKey<int>(id)
            : ValueKey(id),
        child: body,
      );
    return recordKey == null ? body : KeyedSubtree(key: recordKey, child: body);
  }
}

class IntentPrefetch<T> extends StatelessWidget {
  const IntentPrefetch({
    super.key,
    required this.client,
    required this.options,
    required this.child,
    this.saveData = false,
    this.effectiveType,
  });
  final QueryClient client;
  final QueryOptions<T> options;
  final Widget child;
  final bool saveData;
  final String? effectiveType;
  void _warm() => prefetchQuery(
    client,
    options,
    saveData: saveData,
    effectiveType: effectiveType,
  );
  @override
  Widget build(BuildContext context) => Focus(
    onFocusChange: (focused) {
      if (focused) _warm();
    },
    child: MouseRegion(
      onEnter: (_) => _warm(),
      child: Listener(
        behavior: HitTestBehavior.opaque,
        onPointerDown: (_) => _warm(),
        child: child,
      ),
    ),
  );
}
