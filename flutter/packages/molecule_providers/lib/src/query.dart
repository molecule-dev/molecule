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
