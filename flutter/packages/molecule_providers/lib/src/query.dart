import 'dart:async';
import 'dart:collection';
import 'dart:convert';

import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

part 'query_client.dart';
part 'query_resource.dart';

const queryBond = Bond<QueryProvider>('query');
typedef QueryKey = List<Object?>;

Object? _canonical(Object? part) => switch (part) {
  Map<String, Object?> map => SplayTreeMap<String, Object?>.from(
    map.map((key, value) => MapEntry(key, _canonical(value))),
  ),
  List list => list.map(_canonical).toList(),
  _ => part,
};

String hashQueryKey(QueryKey key) => jsonEncode(_canonical(key));
bool keyStartsWith(QueryKey key, QueryKey prefix) =>
    key.length >= prefix.length &&
    hashQueryKey(key.sublist(0, prefix.length)) == hashQueryKey(prefix);

abstract interface class QueryProvider {
  String get name;
  QueryClient createClient({Duration staleTime, Duration gcTime});
  Future<T> fetch<T>(
    QueryKey key,
    Future<T> Function() load, {
    Duration ttl,
    bool force,
  });
  void invalidate([QueryKey prefix]);
  T? peek<T>(QueryKey key);
}

class _Entry<T> {
  final future = Completer<T>();
  DateTime? expires;
  T? value;
}

/// Deduplicates requests and protects replacements from late or failed reads.
class QueryCache implements QueryProvider {
  @override
  String get name => 'memory';
  @override
  QueryClient createClient({
    Duration staleTime = const Duration(minutes: 5),
    Duration gcTime = const Duration(minutes: 30),
  }) => MemoryQueryClient(staleTime: staleTime, gcTime: gcTime, clock: _clock);
  QueryCache({DateTime Function()? clock, this.capacity = 256})
    : _clock = clock ?? DateTime.now {
    if (capacity < 1) throw ArgumentError.value(capacity, 'capacity');
  }
  final DateTime Function() _clock;
  final int capacity;
  final _entries = <String, _Entry<Object?>>{};

  @override
  T? peek<T>(QueryKey key) {
    final entry = _entries[hashQueryKey(key)];
    if (entry == null ||
        entry.expires == null ||
        !_clock().isBefore(entry.expires!))
      return null;
    return entry.value as T?;
  }

  @override
  Future<T> fetch<T>(
    QueryKey key,
    Future<T> Function() load, {
    Duration ttl = const Duration(minutes: 5),
    bool force = false,
  }) {
    final id = hashQueryKey(key);
    final old = _entries.remove(id);
    if (!force &&
        old != null &&
        (old.expires == null || _clock().isBefore(old.expires!))) {
      _entries[id] = old;
      return old.future.future.then((value) => value as T);
    }
    if (_entries.length >= capacity) _entries.remove(_entries.keys.first);
    final next = _Entry<T>();
    _entries[id] = next;
    Future.sync(load).then(
      (value) {
        next.value = value;
        next.expires = _clock().add(ttl);
        next.future.complete(value);
      },
      onError: (Object error, StackTrace stack) {
        if (identical(_entries[id], next)) _entries.remove(id);
        next.future.completeError(error, stack);
      },
    );
    return next.future.future;
  }

  @override
  void invalidate([QueryKey prefix = const []]) {
    _entries.removeWhere(
      (key, _) => keyStartsWith(jsonDecode(key) as QueryKey, prefix),
    );
  }
}

/// TanStack Query-compatible provider (`name: 'tanstack'`) with shared
/// [QueryClient] support, `staleMs` / `gcMs` defaults, retries, cancellation,
/// optimistic mutations with rollback, and [QueryFailure] normalization.
class TanstackQueryProvider implements QueryProvider {
  TanstackQueryProvider({
    QueryClient? client,
    int? staleMs,
    int? gcMs,
    Duration? staleTime,
    Duration? gcTime,
    DateTime Function()? clock,
    Future<void> Function(Duration)? delay,
    this.normalizeErrors = false,
  }) : _externalClient = client,
       defaultStaleTime = staleMs != null
           ? Duration(milliseconds: staleMs)
           : (staleTime ?? const Duration(minutes: 5)),
       defaultGcTime = gcMs != null
           ? Duration(milliseconds: gcMs)
           : (gcTime ?? const Duration(minutes: 30)),
       _clock = clock,
       _delay = delay;

  final QueryClient? _externalClient;
  final Duration defaultStaleTime;
  final Duration defaultGcTime;
  final DateTime Function()? _clock;
  final Future<void> Function(Duration)? _delay;
  final bool normalizeErrors;
  QueryClient? _ownedClient;
  bool _disposed = false;

  @override
  String get name => 'tanstack';

  int get staleMs => defaultStaleTime.inMilliseconds;
  int get gcMs => defaultGcTime.inMilliseconds;

  /// Shared [QueryClient] backing direct provider calls (`query`, `mutate`,
  /// `prefetch`, `cancel`, `setQueryData`, `getQueryData`, `invalidate`).
  QueryClient get client {
    if (_disposed) throw StateError('TanstackQueryProvider disposed');
    return _externalClient ??
        (_ownedClient ??= MemoryQueryClient(
          staleTime: defaultStaleTime,
          gcTime: defaultGcTime,
          clock: _clock,
          delay: _delay,
          normalizeErrors: normalizeErrors,
        ));
  }

  @override
  QueryClient createClient({
    Duration? staleTime,
    Duration? gcTime,
    int? staleMs,
    int? gcMs,
  }) {
    if (_externalClient != null) return _externalClient;
    final resolvedStale = staleMs != null
        ? Duration(milliseconds: staleMs)
        : (staleTime ?? defaultStaleTime);
    final resolvedGc = gcMs != null
        ? Duration(milliseconds: gcMs)
        : (gcTime ?? defaultGcTime);
    return MemoryQueryClient(
      staleTime: resolvedStale,
      gcTime: resolvedGc,
      clock: _clock,
      delay: _delay,
      normalizeErrors: normalizeErrors,
    );
  }

  Future<T> query<T>(QueryOptions<T> options) => client.fetch(options);

  @override
  Future<T> fetch<T>(
    QueryKey key,
    Future<T> Function() load, {
    Duration ttl = const Duration(minutes: 5),
    bool force = false,
  }) {
    if (force) client.invalidate(key);
    return client.fetch<T>(QueryOptions<T>(key, (_) => load(), staleTime: ttl));
  }

  @override
  T? peek<T>(QueryKey key) => client.get<T>(key);

  T? getQueryData<T>(QueryKey key) => client.get<T>(key);

  QueryState<T> getQueryState<T>(QueryKey key) => client.getState<T>(key);

  void setQueryData<T>(QueryKey key, T data) => client.set<T>(key, data);

  void prefetch<T>(QueryOptions<T> options) => client.prefetch(options);

  void Function() subscribe<T>(
    QueryOptions<T> options,
    void Function(QueryState<T>) listener,
  ) => client.subscribe(options, listener);

  @override
  void invalidate([QueryKey prefix = const []]) => client.invalidate(prefix);

  void cancel([QueryKey? prefix]) {
    final active = client;
    if (active is MemoryQueryClient) {
      active.cancel(prefix);
    }
  }

  /// Executes a mutation with optimistic `onMutate` context, automatic rollback
  /// hook via `onError`, post-success callbacks, optional prefix invalidation,
  /// and [QueryFailure] normalization.
  Future<TData> mutate<TData, TVariables, TContext>(
    TVariables variables, {
    required Future<TData> Function(TVariables variables) mutationFn,
    FutureOr<TContext> Function(TVariables variables)? onMutate,
    FutureOr<void> Function(
      Object error,
      TVariables variables,
      TContext? context,
    )?
    onError,
    FutureOr<void> Function(
      TData data,
      TVariables variables,
      TContext? context,
    )?
    onSuccess,
    FutureOr<void> Function(
      TData? data,
      Object? error,
      TVariables variables,
      TContext? context,
    )?
    onSettled,
    List<QueryKey> invalidateKeys = const [],
  }) async {
    TContext? context;
    if (onMutate != null) {
      context = await onMutate(variables);
    }
    try {
      final result = await mutationFn(variables);
      for (final key in invalidateKeys) {
        invalidate(key);
      }
      if (onSuccess != null) {
        await onSuccess(result, variables, context);
      }
      if (onSettled != null) {
        await onSettled(result, null, variables, context);
      }
      return result;
    } catch (rawError) {
      final error = normalizeQueryFailure(
        rawError,
        alwaysWrap: normalizeErrors,
      );
      if (onError != null) {
        await onError(error, variables, context);
      }
      if (onSettled != null) {
        await onSettled(null, error, variables, context);
      }
      Error.throwWithStackTrace(error, StackTrace.current);
    }
  }

  void clear() => client.clear();

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _ownedClient?.clear();
    _ownedClient = null;
  }
}
