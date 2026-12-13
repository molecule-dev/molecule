import 'package:flutter/foundation.dart';

/// A category shared by a contract and its replaceable providers.
final class Bond<T extends Object> {
  const Bond(this.category);
  final String category;
  bool accepts(Object value) => value is T;
}

final _providers = <(String, String?), Object>{};
bool _strict = false;
bool _verbose = false;

void configure({bool? strict, bool? verbose}) {
  _strict = strict ?? _strict;
  _verbose = verbose ?? _verbose;
}

void _log(String message) {
  if (_verbose) debugPrint('[app-bond] $message');
}

void bond<T extends Object>(Bond<T> key, T? provider, {String? name}) {
  if (provider == null) {
    unbond(key, name: name);
    return;
  }
  if (!key.accepts(provider))
    throw ArgumentError('Invalid provider for ${key.category}');
  final slot = (key.category, name);
  if (_strict && _providers.containsKey(slot))
    throw StateError('Already bonded: $slot');
  _providers[slot] = provider;
  _log('bonded $slot');
}

void setProvider<T extends Object>(Bond<T> key, T? provider, {String? name}) =>
    bond(key, provider, name: name);
T? get<T extends Object>(Bond<T> key, {String? name}) =>
    _providers[(key.category, name)] as T?;
T getProvider<T extends Object>(Bond<T> key, {String? name}) =>
    get(key, name: name) ??
    (throw StateError(
      'Missing provider for ${key.category} (${name ?? "singleton"}). ${_providers.isEmpty ? "Run setup before reading providers." : "Check the application wiring."}',
    ));
bool isBonded<T extends Object>(Bond<T> key, {String? name}) =>
    get(key, name: name) != null;
Map<String, T> getAll<T extends Object>(Bond<T> key) => {
  for (final entry in _providers.entries)
    if (entry.key.$1 == key.category && entry.key.$2 != null)
      entry.key.$2!: entry.value as T,
};
bool unbond<T extends Object>(Bond<T> key, {String? name}) {
  _log('unbond ${key.category} $name');
  return _providers.remove((key.category, name)) != null;
}

void unbondAll<T extends Object>(Bond<T> key) {
  _providers.removeWhere((slot, _) => slot.$1 == key.category);
  _log('cleared ${key.category}');
}

void reset() {
  _providers.clear();
  _log('reset');
}
