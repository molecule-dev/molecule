import 'dart:async';

/// Coalesces concurrent restores. The restore's own requests bypass this gate
/// even after asynchronous work in the restore callback.
final class AuthGate {
  AuthGate(
    this.restore, {
    this.timeout = const Duration(seconds: 3),
    this.onFailure,
  });
  final Future<void> Function() restore;
  final Duration timeout;
  final void Function(Object error)? onFailure;
  Future<void>? _pending;

  Future<void> wait() {
    if (Zone.current[this] == true) return Future.value();
    return _pending ??= _open();
  }

  Future<void> _open() async {
    try {
      await runZoned(
        () => Future<void>.sync(restore),
        zoneValues: {this: true},
      ).timeout(timeout);
    } catch (error) {
      // A broken restore cannot permanently block public API requests.
      onFailure?.call(error);
    } finally {
      _pending = null;
    }
  }
}
