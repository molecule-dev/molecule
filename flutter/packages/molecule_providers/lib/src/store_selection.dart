import 'package:flutter/foundation.dart';

import 'state.dart';

/// Reactive projection of a store. Equality preserves the previous value's
/// identity, even when the selector allocates a fresh object on every update.
class StoreSelection<T, R> extends ChangeNotifier
    implements ValueListenable<R> {
  StoreSelection(Store<T> source, this.select, {this.equals})
    : _store = source,
      _value = select(source.value) {
    _store.addListener(_refresh);
  }
  final R Function(T state) select;
  final bool Function(R previous, R next)? equals;
  Store<T> _store;
  R _value;
  @override
  R get value => _value;
  void bind(Store<T> next) {
    if (identical(_store, next)) return;
    final snapshot = select(next.value);
    _store.removeListener(_refresh);
    _store = next;
    _store.addListener(_refresh);
    _commit(snapshot);
  }

  void _refresh() => _commit(select(_store.value));
  void _commit(R next) {
    if (equals?.call(_value, next) ?? _value == next) return;
    _value = next;
    notifyListeners();
  }

  @override
  void dispose() {
    _store.removeListener(_refresh);
    super.dispose();
  }
}
