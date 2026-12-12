import 'dart:convert';
import 'dart:typed_data';

/// Keep diagnostics bounded, reject malformed or credential-bearing echoes,
/// and expose only a user-facing string. Never retain the original error body.
Future<String?> readServerMessage(
  Stream<List<int>> stream,
  Uri url,
  Map<String, String> headers,
  Object? request,
) async {
  final bytes = BytesBuilder(copy: false);
  const limit = 65536;
  var over = false;
  await for (final part in stream) {
    if (bytes.length + part.length > limit) over = true;
    if (!over) bytes.add(part);
  }
  if (over || bytes.isEmpty) return null;
  final Object? decoded;
  try {
    decoded = jsonDecode(utf8.decode(bytes.takeBytes()));
  } on FormatException {
    return null;
  }
  if (decoded is! Map) return null;
  final text = decoded['error'] is String
      ? decoded['error']
      : decoded['message'];
  if (text is! String || text.trim().isEmpty) return null;
  final credential = RegExp(
    r'password|token|key|secret|signature|authorization|cookie|credential|bearer\s+|basic\s+|^code$',
    caseSensitive: false,
  );
  final sensitive = <String>{};
  void collect(Object? data, {bool private = false}) {
    if (data is Map) {
      for (final entry in data.entries) {
        collect(
          entry.value,
          private: private || credential.hasMatch(entry.key.toString()),
        );
      }
    } else if (data is Iterable) {
      for (final value in data) {
        collect(value, private: private);
      }
    } else if (private && data is String && data.isNotEmpty) {
      sensitive.add(data);
      if (data.contains(' ')) sensitive.add(data.split(' ').last);
    }
  }

  collect(url.queryParametersAll);
  collect(headers);
  collect(request);
  collect(decoded);
  if (sensitive.any((value) => value.isNotEmpty && text.contains(value)))
    return null;
  if (RegExp(
    r'\b(Bearer|Basic)\s+\S+|(?:token|secret|password|api[_-]?key|authorization|cookie)\s*[:=]',
    caseSensitive: false,
  ).hasMatch(text))
    return null;
  return text;
}
