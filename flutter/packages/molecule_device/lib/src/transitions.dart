import 'dart:async';

/// Subscribe before reading the baseline, serialize events until it resolves,
/// and propagate cancellation directly even if a device never changes again.
Stream<({T previous, T current})> transitions<T>(
  Future<T> Function() initial,
  Stream<T> source,
) => Stream.multi((sink) {
  final queue = <T>[];
  T? previous;
  bool ready = false, done = false, cancelled = false;
  void emit(T current) {
    if (cancelled) return;
    if (!ready) {
      queue.add(current);
      return;
    }
    sink.add((previous: previous as T, current: current));
    previous = current;
  }

  final subscription = source.listen(
    emit,
    onError: sink.addError,
    onDone: () {
      done = true;
      if (ready) sink.close();
    },
  );
  sink.onCancel = () {
    cancelled = true;
    queue.clear();
    return subscription.cancel();
  };
  Future.sync(initial).then(
    (value) {
      if (cancelled) return;
      previous = value;
      ready = true;
      for (final item in queue) {
        emit(item);
      }
      queue.clear();
      if (done) sink.close();
    },
    onError: (Object error, StackTrace trace) {
      if (cancelled) return;
      sink.addError(error, trace);
      sink.close();
      unawaited(subscription.cancel());
    },
  );
});
