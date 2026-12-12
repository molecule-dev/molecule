/// Detect a likely envelope mismatch without retaining field values or
/// server-provided error messages in developer diagnostics.
List<String> fieldsSentButReportedMissing(Object? sent, Object? body) {
  if (sent is! Map || body is! Map) return const [];
  final fields = <String, String>{};
  void report(Object? key, Object? value) {
    if (key is! String) return;
    final text = value is List
        ? value.whereType<String>().join(' ')
        : value is String
        ? value
        : '';
    fields[key] = '${fields[key] ?? ''} $text';
  }

  final errors = body['errors'];
  if (errors is Map) {
    errors.forEach(report);
  } else if (errors is List) {
    for (final entry in errors.whereType<Map>()) {
      final field = entry['field'] ?? entry['path'] ?? entry['param'];
      report(
        field is List ? field.firstOrNull : field,
        entry['message'] ?? entry['msg'],
      );
    }
  } else {
    const keys = {
      'error',
      'errors',
      'errorKey',
      'message',
      'statusCode',
      'status',
    };
    for (final entry in body.entries) {
      if (!keys.contains(entry.key) &&
          (entry.value is String || entry.value is List))
        report(entry.key, entry.value);
    }
  }
  final missing = RegExp(
    r'\b(?:blank|required|missing|empty|must be (?:present|provided|given))\b',
    caseSensitive: false,
  );
  for (final field in fields.entries) {
    final value = sent[field.key];
    if (value == null || value == '' || !missing.hasMatch(field.value))
      return const [];
  }
  return fields.keys.toList()..sort();
}
