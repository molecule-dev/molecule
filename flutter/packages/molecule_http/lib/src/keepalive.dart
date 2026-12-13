import 'dart:convert';
import 'dart:typed_data';

import 'contract.dart';

/// The largest request body a write is kept alive with by default (8 KiB).
const int keepaliveDefaultMaxBodyBytes = 8 * 1024;

/// In-flight keepalive byte budget staying safely below Fetch's 64 KiB cap (48 KiB).
const int keepaliveInFlightBudgetBytes = 48 * 1024;

/// Returns the encoded byte length of a request body, or `null` when unknown up
/// front (such as [MultipartBody] or an unserializable object).
int? requestBodyBytes(Object? body) {
  if (body == null) return 0;
  if (body is MultipartBody) return null;
  if (body is String) return utf8.encode(body).length;
  if (body is Uint8List) return body.length;
  if (body is TypedData) return body.lengthInBytes;
  if (body is ByteBuffer) return body.lengthInBytes;
  if (body is Map || body is List) {
    try {
      return utf8.encode(jsonEncode(body)).length;
    } catch (_) {
      return null;
    }
  }
  return null;
}

/// The keepalive body bytes currently reserved (defaults to [KeepaliveBudget.shared]).
int keepaliveBytesInFlight([KeepaliveBudget? budget]) =>
    (budget ?? KeepaliveBudget.shared).inFlightBytes;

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
            bytes > keepaliveDefaultMaxBodyBytes ||
            bytes + _reserved > keepaliveInFlightBudgetBytes))
      return null;
    _reserved += bytes;
    var released = false;
    return () {
      if (!released) _reserved -= bytes;
      released = true;
    };
  }
}
