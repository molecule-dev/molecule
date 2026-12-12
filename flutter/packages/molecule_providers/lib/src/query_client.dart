part of 'query.dart';

enum QueryStatus { idle, loading, success, error }

class QueryState<T> {
  const QueryState({
    this.data,
    this.status = QueryStatus.idle,
    this.error,
    this.isFetching = false,
    this.updatedAt,
    this.isPreviousData = false,
  });
  final T? data;
  final QueryStatus status;
  final Object? error;
  final bool isFetching, isPreviousData;
  final DateTime? updatedAt;
}

class QueryOptions<T> {
  QueryOptions(
    QueryKey key,
    this.fetch, {
    this.normalizeData,
    this.staleTime,
    this.gcTime,
    this.enabled = true,
    this.principal,
    this.keepPreviousData = false,
  }) : key = List.unmodifiable(key) {
    if (keepPreviousData && principal == null)
      throw ArgumentError('Previous data requires a principal');
  }
  final QueryKey key;
  final Future<T> Function(Cancellation signal) fetch;
  final T Function(T)? normalizeData;
  final Duration? staleTime, gcTime;
  final bool enabled, keepPreviousData;
  final String? principal;
}

class _Request<T> {
  final signal = Cancellation();
  final result = Completer<T>();
  bool demanded = false;
}

class _Document<T> {
  _Document(this.gcTime);
  final Duration gcTime;
  QueryState<T> state = QueryState<T>();
  final listeners = <void Function(QueryState<T>)>{};
  Timer? timer;
  _Request<T>? request;
  bool stale = true;
  T Function(T)? normalize;
  void publish(QueryState<T> next) {
    state = next;
    for (final callback in listeners.toList()) {
      if (!identical(state, next)) break;
      if (listeners.contains(callback)) callback(next);
    }
  }

  void detach() {
    timer?.cancel();
    final old = request;
    request = null;
    old?.signal.abort();
    listeners.clear();
  }
}

abstract interface class QueryClient {
  T? get<T>(QueryKey key);
  QueryState<T> getState<T>(QueryKey key);
  Future<T> fetch<T>(QueryOptions<T> options);
  void prefetch<T>(QueryOptions<T> options);
  void set<T>(QueryKey key, T data);
  void invalidate(QueryKey prefix);
  void Function() subscribe<T>(
    QueryOptions<T> options,
    void Function(QueryState<T>) listener,
  );
  void clear();
}

class MemoryQueryClient implements QueryClient {
  MemoryQueryClient({
    this.staleTime = const Duration(minutes: 5),
    this.gcTime = const Duration(minutes: 30),
    DateTime Function()? clock,
  }) : _now = clock ?? DateTime.now;
  final Duration staleTime, gcTime;
  final DateTime Function() _now;
  final _docs = <String, _Document<Object?>>{};
  final _detached = <Cancellation>{};
  _Document<T> _entry<T>(String id, [QueryOptions<T>? options]) {
    final doc = _docs.putIfAbsent(
      id,
      () => _Document<T>(options?.gcTime ?? gcTime),
    ) as _Document<T>;
    final normalize = options?.normalizeData;
    if (normalize != null) {
      doc.normalize = normalize;
      final s = doc.state;
      if (s.updatedAt != null) {
        final value = normalize(s.data as T);
        if (!identical(value, s.data))
          doc.publish(
            QueryState(
              data: value,
              status: s.status,
              isFetching: s.isFetching,
              updatedAt: s.updatedAt,
              error: s.error,
            ),
          );
      }
    }
    return doc;
  }

  @override
  T? get<T>(QueryKey key) => getState<T>(key).data;
  @override
  QueryState<T> getState<T>(QueryKey key) =>
      (_docs[hashQueryKey(key)]?.state as QueryState<T>?) ?? QueryState<T>();
  void _collect<T>(String id, _Document<T> doc) {
    doc.timer?.cancel();
    if (doc.listeners.isNotEmpty ||
        doc.request != null ||
        !identical(_docs[id], doc))
      return;
    doc.timer = Timer(doc.gcTime, () {
      if (identical(_docs[id], doc) &&
          doc.request == null &&
          doc.listeners.isEmpty)
        _docs.remove(id);
    });
  }

  Future<T> _load<T>(QueryOptions<T> options, bool demanded) {
    final id = hashQueryKey(options.key);
    final doc = _entry<T>(id, options);
    final current = doc.state;
    if (!doc.stale &&
        current.updatedAt != null &&
        _now().difference(current.updatedAt!) <
            (options.staleTime ?? staleTime))
      return Future.value(current.data as T);
    final existing = doc.request;
    if (existing != null) {
      if (demanded) existing.demanded = true;
      return existing.result.future;
    }
    doc.timer?.cancel();
    final request = _Request<T>()..demanded = demanded;
    doc.request = request;
    doc.publish(
      QueryState<T>(
        data: current.data,
        updatedAt: current.updatedAt,
        status: current.updatedAt == null
            ? QueryStatus.loading
            : current.status,
        isFetching: true,
        error: current.error,
      ),
    );
    Future.sync(() => options.fetch(request.signal))
        .then((raw) => doc.normalize == null ? raw : doc.normalize!(raw))
        .then(
          (value) {
            if (identical(doc.request, request)) {
              doc.request = null;
              doc.stale = false;
              doc.publish(
                QueryState<T>(
                  data: value,
                  updatedAt: _now(),
                  status: QueryStatus.success,
                ),
              );
              _collect(id, doc);
            }
            request.result.complete(value);
          },
          onError: (Object error, StackTrace stack) {
            if (identical(doc.request, request)) {
              doc.request = null;
              doc.publish(
                QueryState<T>(
                  data: current.data,
                  updatedAt: current.updatedAt,
                  error: error,
                  status: QueryStatus.error,
                ),
              );
              _collect(id, doc);
            }
            request.result.completeError(error, stack);
          },
        )
        .whenComplete(() => _detached.remove(request.signal));
    return request.result.future;
  }

  @override
  Future<T> fetch<T>(QueryOptions<T> options) => _load(options, true);
  @override
  void prefetch<T>(QueryOptions<T> options) {
    if (options.enabled) _load(options, false).ignore();
  }

  @override
  void set<T>(QueryKey key, T data) {
    final id = hashQueryKey(key);
    final doc = _entry<T>(id);
    final next = doc.normalize == null ? data : doc.normalize!(data);
    final old = doc.request;
    doc.request = null;
    if (old != null) {
      if (old.demanded) {
        _detached.add(old.signal);
      } else {
        old.signal.abort();
      }
    }
    doc.stale = false;
    doc.publish(
      QueryState<T>(data: next, updatedAt: _now(), status: QueryStatus.success),
    );
    _collect(id, doc);
  }

  @override
  void invalidate(QueryKey prefix) {
    for (final e in _docs.entries) {
      if (keyStartsWith(jsonDecode(e.key) as QueryKey, prefix))
        e.value.stale = true;
    }
  }

  @override
  void Function() subscribe<T>(
    QueryOptions<T> options,
    void Function(QueryState<T>) listener,
  ) {
    final id = hashQueryKey(options.key);
    final doc = _entry<T>(id, options);
    doc.timer?.cancel();
    doc.listeners.add(listener);
    listener(doc.state);
    if (options.enabled && identical(_docs[id], doc)) prefetch(options);
    return () {
      if (!doc.listeners.remove(listener) || doc.listeners.isNotEmpty) return;
      final old = doc.request;
      if (old != null && !old.demanded) {
        doc.request = null;
        final s = doc.state;
        doc.state = s.updatedAt == null
            ? QueryState<T>()
            : QueryState<T>(
                data: s.data,
                status: s.status,
                error: s.error,
                updatedAt: s.updatedAt,
              );
        old.signal.abort();
      }
      _collect(id, doc);
    };
  }

  @override
  void clear() {
    for (final doc in _docs.values) {
      doc.detach();
    }
    _docs.clear();
    for (final signal in _detached) {
      signal.abort();
    }
    _detached.clear();
  }
}

bool shouldPrefetch({bool saveData = false, String? effectiveType}) =>
    !saveData && !RegExp(r'(^|-)2g$').hasMatch(effectiveType ?? '');
void Function() whenIdle(
  void Function() callback, {
  Duration delay = const Duration(milliseconds: 300),
}) => Timer(delay, callback).cancel;
void prefetchQuery<T>(
  QueryClient client,
  QueryOptions<T> options, {
  bool saveData = false,
  String? effectiveType,
}) {
  if (shouldPrefetch(saveData: saveData, effectiveType: effectiveType))
    client.prefetch(options);
}
