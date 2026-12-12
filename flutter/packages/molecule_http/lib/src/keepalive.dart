import 'contract.dart';

/// The default fits below Fetch's shared 64 KiB keepalive quota.
final class KeepaliveBudget {
  static final shared = KeepaliveBudget();
  int _reserved = 0;
  int get inFlightBytes => _reserved;
  void Function()? reserve({
    required HttpMethod method,
    required bool sameOrigin,
    required int bytes,
    bool? enabled,
  }) {
    if (bytes < 0) throw RangeError.value(bytes);
    if (enabled == false) return null;
    if (enabled == null &&
        (!sameOrigin ||
            const {
              HttpMethod.get,
              HttpMethod.head,
              HttpMethod.options,
            }.contains(method) ||
            bytes > 8192 ||
            bytes + _reserved > 49152))
      return null;
    _reserved += bytes;
    var released = false;
    return () {
      if (!released) _reserved -= bytes;
      released = true;
    };
  }
}
