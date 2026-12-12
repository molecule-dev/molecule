import 'dart:async';

import 'package:flutter/foundation.dart';

import 'state_tools.dart';

typedef OptimisticSnapshot<T> = ({T value, bool pending, Object? error});
typedef Confirm<T> = void Function(T Function(T) change);
typedef Commit<T> = Future<T?> Function(T next, T previous, Confirm<T> confirm);

/// Saves one change at a time. While a request runs, only the newest
/// unsent intent is retained. Failed saves restore acknowledged progress.
class OptimisticValue<T> extends ChangeNotifier
    implements ValueListenable<OptimisticSnapshot<T>> {
  OptimisticValue(
    T initial, {
    required this.commit,
    this.equals = shallowEqual,
    this.onError,
  }) : _confirmed = initial,
       _desired = initial,
       _snapshot = (value: initial, pending: false, error: null);
  final Commit<T> commit;
  final bool Function(T, T) equals;
  final void Function(Object error, T confirmed)? onError;
  T _confirmed, _desired;
  int _revision = 0;
  bool _running = false, _disposed = false;
  OptimisticSnapshot<T> _snapshot;
  Completer<OptimisticSnapshot<T>>? _completion;
  @override
  OptimisticSnapshot<T> get value => _snapshot;

  void _publish(bool pending, [Object? error]) {
    final next = (value: _desired, pending: pending, error: error);
    if (next != _snapshot) {
      _snapshot = next;
      if (!_disposed) notifyListeners();
    }
    if (!_snapshot.pending) {
      _completion?.complete(_snapshot);
      _completion = null;
    }
  }

  Future<void> _save() async {
    _running = true;
    Object? failure;
    while (true) {
      final sent = _desired;
      final revision = _revision;
      _publish(true);
      var accepted = false;
      var active = true;
      try {
        final result = await commit(sent, _confirmed, (change) {
          if (!active) return;
          _confirmed = change(_confirmed);
          accepted = true;
        });
        _confirmed = result ?? (accepted ? _confirmed : sent);
      } catch (error) {
        if (revision == _revision) failure = error;
      } finally {
        active = false;
      }
      if (revision == _revision || equals(_desired, _confirmed)) break;
    }
    _desired = _confirmed;
    _running = false;
    _publish(false, failure);
    if (failure != null && onError != null) {
      try {
        onError!(failure, _confirmed);
      } catch (error, stack) {
        FlutterError.reportError(
          FlutterErrorDetails(
            exception: error,
            stack: stack,
            library: 'molecule_providers',
          ),
        );
      }
    }
  }

  void set(T next) {
    if (_disposed) throw StateError('Optimistic value disposed');
    _revision++;
    _desired = next;
    if (_running) {
      _publish(true);
    } else if (equals(next, _confirmed)) {
      _desired = _confirmed;
      _publish(false);
    } else {
      unawaited(_save());
    }
  }

  void update(T Function(T) change) => set(change(_desired));
  void sync(T server) {
    _confirmed = server;
    if (!_running) {
      _desired = server;
      _publish(false, value.error);
    }
  }

  Future<OptimisticSnapshot<T>> settled() => value.pending
      ? (_completion ??= Completer()).future
      : Future.value(value);
  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
