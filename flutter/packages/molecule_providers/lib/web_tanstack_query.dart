import 'dart:async';
import 'dart:js_interop';

import 'package:molecule_http/molecule_http.dart' show Cancellation;
import 'package:web/web.dart' as web;

import 'src/query.dart';

@JS('QueryCore.QueryClient')
extension type _Client._(JSObject _) implements JSObject {
  external _Client(JSObject config);
  external _Cache getQueryCache();
  external JSPromise<JSBoxedDartObject> fetchQuery(JSObject options);
  external JSPromise<JSAny?> prefetchQuery(JSObject options);
  external void setQueryData(JSAny key, JSBoxedDartObject value);
  external JSPromise<JSAny?> cancelQueries([JSObject filters]);
  external JSPromise<JSAny?> invalidateQueries(JSObject filters);
  external void clear();
}

@JS('QueryCore.QueryObserver')
extension type _Observer._(JSObject _) implements JSObject {
  external _Observer(_Client client, JSObject options);
  external JSFunction subscribe(JSFunction callback);
}

extension type _Cache._(JSObject _) implements JSObject {
  external _Query build(_Client client, JSObject options);
  external _Query? find(JSObject filters);
}

extension type _Query._(JSObject _) implements JSObject {
  external _State get state;
  external void setState(JSObject patch);
}

extension type _State._(JSObject _) implements JSObject {
  external JSBoxedDartObject? get data;
  external String get status;
  external String get fetchStatus;
  external JSAny? get error;
  external int get dataUpdatedAt;
}

extension type _Context._(JSObject _) implements JSObject {
  external web.AbortSignal get signal;
}

@JS('WeakMap')
extension type _Normalizers._(JSObject _) implements JSObject {
  external _Normalizers();
  external JSBoxedDartObject? get(_Query query);
  external void set(_Query query, JSBoxedDartObject normalize);
}

class _Value {
  const _Value(this.value);
  final Object? value;
}

JSObject _object(Map<String, Object?> map) => map.jsify() as JSObject;

/// Expose @tanstack/query-core as QueryCore in the web entry point. Query
/// keys are JSON. Values stay boxed so Dart types and null survive caching.
class TanStackQueries extends QueryCache {
  @override
  String get name => 'tanstack';
  @override
  QueryClient createClient({
    Duration staleTime = const Duration(minutes: 5),
    Duration gcTime = const Duration(minutes: 30),
  }) => TanStackQueryClient(staleTime: staleTime, gcTime: gcTime);
}

class TanStackQueryClient implements QueryClient {
  TanStackQueryClient({
    this.staleTime = const Duration(minutes: 5),
    this.gcTime = const Duration(minutes: 30),
  }) : _client = _Client(
         _object({
           'defaultOptions': {
             'queries': {
               'retry': false,
               'structuralSharing': false,
               'gcTime': gcTime.inMilliseconds,
               'staleTime': staleTime.inMilliseconds,
             },
           },
         }),
       );
  final Duration staleTime, gcTime;
  final _Client _client;
  final _normalizers = _Normalizers();
  // A canceled TanStack fetch may resolve with a subsequent optimistic write.
  // Keep callers from mistaking that replacement for a remote response.
  final _reads = <String, Set<Object>>{};
  _Query? _find(QueryKey key) =>
      _client.getQueryCache().find(_object({'queryKey': key, 'exact': true}));
  T _normalize<T>(_Query? query, T data) {
    final fn = query == null ? null : _normalizers.get(query)?.toDart;
    return fn == null ? data : (fn as T Function(T))(data);
  }

  @override
  T? get<T>(QueryKey key) => getState<T>(key).data;
  @override
  QueryState<T> getState<T>(QueryKey key) {
    final state = _find(key)?.state;
    if (state == null) return QueryState<T>();
    final fetching = state.fetchStatus == 'fetching';
    return QueryState<T>(
      data: (state.data?.toDart as _Value?)?.value as T?,
      isFetching: fetching,
      status: switch (state.status) {
        'success' => QueryStatus.success,
        'error' => QueryStatus.error,
        _ => fetching ? QueryStatus.loading : QueryStatus.idle,
      },
      error: state.error,
      updatedAt: state.dataUpdatedAt == 0
          ? null
          : DateTime.fromMillisecondsSinceEpoch(state.dataUpdatedAt),
    );
  }

  JSObject _options<T>(QueryOptions<T> options) {
    final query = _client.getQueryCache().build(
      _client,
      _object({'queryKey': options.key}),
    );
    final normalize = options.normalizeData;
    if (normalize != null) {
      _normalizers.set(query, normalize.toJSBox);
      final old = query.state.data;
      if (old != null) {
        final raw = (old.toDart as _Value).value as T;
        final next = normalize(raw);
        if (!identical(raw, next))
          query.setState(_object({'data': _Value(next).toJSBox}));
      }
    }
    Future<JSBoxedDartObject> load(_Context context) async {
      final signal = Cancellation();
      final abort = context.signal;
      final listener = ((web.Event _) => signal.abort()).toJS;
      abort.addEventListener('abort', listener);
      if (abort.aborted) signal.abort();
      try {
        final data = await options.fetch(signal);
        return _Value(_normalize<T>(query, data)).toJSBox;
      } finally {
        abort.removeEventListener('abort', listener);
      }
    }

    return _object({
      'queryKey': options.key,
      'queryFn': ((_Context ctx) => load(ctx).toJS).toJS,
      'enabled': options.enabled,
      'staleTime': (options.staleTime ?? staleTime).inMilliseconds,
      'gcTime': (options.gcTime ?? gcTime).inMilliseconds,
      'retry': false,
      'structuralSharing': false,
    });
  }

  @override
  Future<T> fetch<T>(QueryOptions<T> options) async {
    final id = hashQueryKey(options.key);
    final ticket = Object();
    final reads = _reads.putIfAbsent(id, () => {});
    reads.add(ticket);
    try {
      final result = await _client.fetchQuery(_options(options)).toDart;
      if (!identical(_reads[id], reads)) throw StateError('Query superseded');
      return (result.toDart as _Value).value as T;
    } finally {
      reads.remove(ticket);
      if (reads.isEmpty && identical(_reads[id], reads)) _reads.remove(id);
    }
  }

  @override
  void prefetch<T>(QueryOptions<T> options) {
    if (options.enabled) _client.prefetchQuery(_options(options));
  }

  @override
  void set<T>(QueryKey key, T data) {
    final value = _normalize<T>(_find(key), data);
    _reads.remove(hashQueryKey(key));
    _client.cancelQueries(_object({'queryKey': key, 'exact': true}));
    _client.setQueryData(key.jsify()!, _Value(value).toJSBox);
  }

  @override
  void invalidate(QueryKey prefix) {
    _client.invalidateQueries(
      _object({'queryKey': prefix, 'refetchType': 'none'}),
    );
  }

  @override
  void Function() subscribe<T>(
    QueryOptions<T> options,
    void Function(QueryState<T>) listener,
  ) {
    final observer = _Observer(_client, _options(options));
    void relay() => listener(getState<T>(options.key));
    relay();
    final stop = observer.subscribe(((JSAny? _) => relay()).toJS);
    return () => stop.callAsFunction();
  }

  @override
  void clear() {
    _reads.clear();
    _client.cancelQueries();
    _client.clear();
  }
}
