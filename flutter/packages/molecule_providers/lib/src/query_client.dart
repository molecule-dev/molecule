part of 'query.dart';

enum QueryStatus { idle, loading, success, error }

/// Normalized failure wrapper preserving [HttpError], [I18nError], HTTP
/// status, error code, original [cause], and retryability classification.
final class QueryFailure implements Exception, RequestFailure {
  const QueryFailure({
    required this.cause,
    required this.message,
    this.status,
    this.code,
    this.retryable = false,
    this.aborted = false,
    this.httpError,
    this.i18nError,
  });

  factory QueryFailure.from(Object error) {
    if (error is QueryFailure) return error;
    if (error is HttpError) {
      final retryable =
          error.kind == HttpFailure.network ||
          error.kind == HttpFailure.timeout ||
          error.status == 408 ||
          error.status == 429 ||
          error.status >= 500;
      return QueryFailure(
        cause: error,
        message: error.message ?? error.toString(),
        status: error.status == 0 ? null : error.status,
        code: error.code,
        retryable: !error.aborted && retryable,
        aborted: error.aborted,
        httpError: error,
      );
    }
    if (error is I18nError) {
      return QueryFailure(
        cause: error,
        message: error.toString(),
        code: error.key,
        retryable: false,
        i18nError: error,
      );
    }
    if (error is RequestFailure) {
      final status = error.statusCode == 0 ? null : error.statusCode;
      final retryable =
          !error.aborted &&
          (status == null || status == 408 || status == 429 || status >= 500);
      return QueryFailure(
        cause: error,
        message: error.message ?? error.toString(),
        status: status,
        retryable: retryable,
        aborted: error.aborted,
      );
    }
    if (error is TimeoutException) {
      return QueryFailure(
        cause: error,
        message: error.message ?? error.toString(),
        retryable: true,
      );
    }
    return QueryFailure(
      cause: error,
      message: error.toString(),
      retryable: false,
    );
  }

  final Object cause;
  @override
  final String message;
  final int? status;
  final String? code;
  final bool retryable;
  @override
  final bool aborted;
  final HttpError? httpError;
  final I18nError? i18nError;

  @override
  int get statusCode => status ?? 0;

  @override
  String toString() => 'QueryFailure($message)';
}

/// Normalizes thrown values for query storage/propagation. Non-[Error] and
/// non-[Exception] rejections (such as raw strings) are always wrapped in a
/// [QueryFailure]; when [alwaysWrap] is true, every failure is wrapped.
Object normalizeQueryFailure(Object error, {bool alwaysWrap = false}) {
  if (error is QueryFailure) return error;
  if (alwaysWrap) return QueryFailure.from(error);
  if (error is Error || error is Exception) return error;
  return QueryFailure.from(error);
}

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

  /// Normalized [QueryFailure] view of [error], or `null` when healthy.
  QueryFailure? get failure => error == null ? null : QueryFailure.from(error!);
}

class QueryOptions<T> {
  QueryOptions(
    QueryKey key,
    this.fetch, {
    this.normalizeData,
    this.staleTime,
    this.gcTime,
    this.staleMs,
    this.gcMs,
    this.enabled = true,
    this.principal,
    this.keepPreviousData = false,
    this.retries = 0,
    this.retryDelay,
    this.shouldRetry,
  }) : key = List.unmodifiable(key) {
    if (keepPreviousData && principal == null) {
      throw ArgumentError('Previous data requires a principal');
    }
    if (retries < 0) {
      throw ArgumentError.value(retries, 'retries');
    }
  }
  final QueryKey key;
  final Future<T> Function(Cancellation signal) fetch;
  final T Function(T)? normalizeData;
  final Duration? staleTime, gcTime;
  final int? staleMs, gcMs;
  final bool enabled, keepPreviousData;
  final String? principal;
  final int retries;
  final Duration Function(int attempt, Object error)? retryDelay;
  final bool Function(int attempt, Object error)? shouldRetry;

  Duration? get effectiveStaleTime =>
      staleMs != null ? Duration(milliseconds: staleMs!) : staleTime;

  Duration? get effectiveGcTime =>
      gcMs != null ? Duration(milliseconds: gcMs!) : gcTime;
}

class _Request<T> {
  final signal = Cancellation();
  final result = Completer<T>();
  bool demanded = false;
}

class _Document<T> {
  _Document(this.gcTime);
  Duration gcTime;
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

  bool get hasListeners => listeners.isNotEmpty;

  void revertFetching() {
    final s = state;
    publish(
      s.updatedAt == null
          ? QueryState<T>()
          : QueryState<T>(
              data: s.data,
              status: s.status,
              error: s.error,
              updatedAt: s.updatedAt,
            ),
    );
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

Duration _defaultRetryDelay(int attempt, Object _) =>
    Duration(milliseconds: 100 * (1 << attempt.clamp(0, 10)));

class MemoryQueryClient implements QueryClient {
  MemoryQueryClient({
    this.staleTime = const Duration(minutes: 5),
    this.gcTime = const Duration(minutes: 30),
    DateTime Function()? clock,
    Future<void> Function(Duration)? delay,
    this.normalizeErrors = false,
  }) : _now = clock ?? DateTime.now,
       _delay = delay ?? Future<void>.delayed;

  final Duration staleTime, gcTime;
  final DateTime Function() _now;
  final Future<void> Function(Duration) _delay;
  final bool normalizeErrors;
  final _docs = <String, _Document<Object?>>{};
  final _detached = <Cancellation>{};

  _Document<T> _entry<T>(String id, [QueryOptions<T>? options]) {
    final doc = _docs.putIfAbsent(
      id,
      () => _Document<T>(options?.effectiveGcTime ?? gcTime),
    ) as _Document<T>;
    if (options?.effectiveGcTime case final customGc?) {
      doc.gcTime = customGc;
    }
    final normalize = options?.normalizeData;
    if (normalize != null) {
      doc.normalize = normalize;
      final s = doc.state;
      if (s.updatedAt != null) {
        final value = normalize(s.data as T);
        if (!identical(value, s.data)) {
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
    }
    return doc;
  }

  @override
  T? get<T>(QueryKey key) => getState<T>(key).data;

  @override
  QueryState<T> getState<T>(QueryKey key) =>
      (_docs[hashQueryKey(key)]?.state as QueryState<T>?) ?? QueryState<T>();

  void _collect(String id, _Document<Object?> doc) {
    doc.timer?.cancel();
    if (doc.hasListeners || doc.request != null || !identical(_docs[id], doc)) {
      return;
    }
    doc.timer = Timer(doc.gcTime, () {
      if (identical(_docs[id], doc) &&
          doc.request == null &&
          !doc.hasListeners) {
        _docs.remove(id);
      }
    });
  }

  Future<T> _executeWithRetries<T>(
    QueryOptions<T> options,
    Cancellation signal,
  ) async {
    var attempt = 0;
    while (true) {
      try {
        return await Future.sync(() => options.fetch(signal));
      } catch (rawError, stackTrace) {
        final normalized = normalizeQueryFailure(
          rawError,
          alwaysWrap: normalizeErrors,
        );
        final failure = QueryFailure.from(rawError);
        final canRetry =
            !signal.isCancelled &&
            attempt < options.retries &&
            (options.shouldRetry?.call(attempt, normalized) ??
                failure.retryable);
        if (!canRetry) {
          Error.throwWithStackTrace(normalized, stackTrace);
        }
        final wait =
            options.retryDelay?.call(attempt, normalized) ??
            _defaultRetryDelay(attempt, normalized);
        attempt++;
        if (wait > Duration.zero) {
          await Future.any<void>([_delay(wait), signal.cancelled]);
        }
        if (signal.isCancelled) {
          Error.throwWithStackTrace(normalized, stackTrace);
        }
      }
    }
  }

  Future<T> _load<T>(QueryOptions<T> options, bool demanded) {
    final id = hashQueryKey(options.key);
    final doc = _entry<T>(id, options);
    final current = doc.state;
    if (!doc.stale &&
        current.updatedAt != null &&
        _now().difference(current.updatedAt!) <
            (options.effectiveStaleTime ?? staleTime)) {
      return Future.value(current.data as T);
    }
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
    _executeWithRetries(options, request.signal)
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
            if (!request.result.isCompleted) {
              request.result.complete(value);
            }
          },
          onError: (Object error, StackTrace stack) {
            final normalized = normalizeQueryFailure(
              error,
              alwaysWrap: normalizeErrors,
            );
            if (identical(doc.request, request)) {
              doc.request = null;
              doc.publish(
                QueryState<T>(
                  data: current.data,
                  updatedAt: current.updatedAt,
                  error: normalized,
                  status: QueryStatus.error,
                ),
              );
              _collect(id, doc);
            }
            if (!request.result.isCompleted) {
              request.result.completeError(normalized, stack);
            }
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
      if (keyStartsWith(jsonDecode(e.key) as QueryKey, prefix)) {
        e.value.stale = true;
      }
    }
  }

  /// Cancels active in-flight queries matching [prefix] (or all queries when
  /// [prefix] is null/empty) without publishing an error over cached data.
  void cancel([QueryKey? prefix]) {
    final targetPrefix = prefix ?? const [];
    for (final entry in _docs.entries) {
      if (!keyStartsWith(jsonDecode(entry.key) as QueryKey, targetPrefix)) {
        continue;
      }
      final doc = entry.value;
      final old = doc.request;
      if (old == null) continue;
      doc.request = null;
      old.signal.abort();
      doc.revertFetching();
      _collect(entry.key, doc);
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
  if (shouldPrefetch(saveData: saveData, effectiveType: effectiveType)) {
    client.prefetch(options);
  }
}
