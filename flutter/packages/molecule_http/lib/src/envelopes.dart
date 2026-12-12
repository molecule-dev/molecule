import 'contract.dart';

const _metadata = {
  'total',
  'limit',
  'offset',
  'page',
  'pageSize',
  'per_page',
  'perPage',
  'count',
  'unreadCount',
  'unread_count',
  'hasMore',
  'has_more',
  'cursor',
  'nextCursor',
  'next_cursor',
  'meta',
  'links',
};

bool _transport(Object? input) =>
    input is Map && input['status'] is num && input.containsKey('data');

/// Accept only an unambiguous collection and optional pagination metadata.
List<T> unwrapList<T>(Object? input) {
  final body = input is HttpResponse
      ? input.data
      : _transport(input)
      ? (input as Map)['data']
      : input;
  if (body is List) return body.cast<T>();
  if (body is! Map) return [];
  final collections = body.entries.where(
    (e) => e.value is List && !_metadata.contains(e.key),
  );
  if (collections.length != 1) return [];
  final rows = collections.single;
  for (final entry in body.entries) {
    if (entry.key == rows.key || _metadata.contains(entry.key)) continue;
    if ((entry.key == '${rows.key}Count' || entry.key == '${rows.key}_count') &&
        entry.value is num)
      continue;
    return [];
  }
  return (rows.value as List).cast<T>();
}

/// Strip transport and pure data envelopes, keeping resource-owned data fields.
T? unwrapSingle<T>(Object? input) {
  final response = input is HttpResponse || _transport(input);
  final Object? body;
  if (input is HttpResponse) {
    body = input.data;
  } else if (input is Map && input.isNotEmpty) {
    if (!input.containsKey('data') ||
        !response &&
            input.keys.any((key) => key != 'data' && !_metadata.contains(key)))
      return input as T;
    body = input['data'];
  } else {
    return null;
  }
  if (body == null || body is List || body is Map && body.isEmpty) return null;
  if (response &&
      body is Map &&
      body.length == 1 &&
      body['data'] is Map &&
      (body['data'] as Map).isNotEmpty) {
    return body['data'] as T;
  }
  return body as T;
}
