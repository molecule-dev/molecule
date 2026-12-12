typedef SearchDoc = Map<String, Object?>;

class SearchFilter {
  const SearchFilter(this.field, this.values, {this.negate = false});
  final String field;
  final List<String> values;
  final bool negate;

  bool matches(SearchDoc doc) {
    final raw = doc[field];
    final candidates = raw is Iterable ? raw : [raw];
    final wanted = values.map((e) => e.toLowerCase());
    final found = candidates.where((e) => e != null).any((e) {
      final s = e.toString().toLowerCase();
      return wanted.any(
        (v) => v.endsWith('*')
            ? s.startsWith(v.substring(0, v.length - 1))
            : s == v,
      );
    });
    return negate != found;
  }
}

List<String> tokenize(String raw) =>
    RegExp(r'(?:[^"\s]|"[^"]*(?:"|$))+')
        .allMatches(raw)
        .map((m) => m[0]!)
        .toList();
String unquote(String token) => token.replaceAll(RegExp(r'^"|"$'), '').trim();
String extractFieldText(SearchDoc doc, String field) {
  final value = doc[field];
  return value is Iterable
      ? value.map((v) => v ?? '').join(' ')
      : value?.toString() ?? '';
}

class SearchQuery {
  const SearchQuery(
    this.text, {
    this.raw = '',
    this.phrases = const [],
    this.exclude = const [],
    this.filters = const [],
    this.limit,
  });
  final String raw, text;
  final List<String> phrases, exclude;
  final List<SearchFilter> filters;
  final int? limit;

  bool accepts(SearchDoc doc, Iterable<String> texts) {
    if (!filters.every((f) => f.matches(doc))) return false;
    final lower = texts.map((s) => s.toLowerCase()).toList();
    return phrases.every(
          (p) => lower.any((s) => s.contains(p.toLowerCase())),
        ) &&
        !exclude.any((word) => lower.any(_boundary([word]).hasMatch));
  }
}

SearchQuery parseQuery(String raw, {List<String>? filterFields, int? limit}) {
  final terms = <String>[], phrases = <String>[], exclude = <String>[];
  final filters = <SearchFilter>[];
  for (final token in tokenize(raw)) {
    final negate = token.startsWith('-') && token.length > 1;
    final value = negate ? token.substring(1) : token;
    final colon = value.indexOf(':');
    if (value.startsWith('"')) {
      final phrase = unquote(value);
      if (phrase.isNotEmpty) (negate ? exclude : phrases).add(phrase);
    } else if (colon > 0 &&
        (filterFields?.contains(value.substring(0, colon)) ?? true)) {
      final values = value
          .substring(colon + 1)
          .split(',')
          .map((s) => unquote(s.trim()))
          .where((s) => s.isNotEmpty)
          .toList();
      if (values.isNotEmpty)
        filters.add(
          SearchFilter(value.substring(0, colon), values, negate: negate),
        );
    } else {
      (negate ? exclude : terms).add(value);
    }
  }
  return SearchQuery(
    terms.join(' '),
    raw: raw,
    phrases: phrases,
    exclude: exclude,
    filters: filters,
    limit: limit,
  );
}

String formatQuery(SearchQuery q) {
  String quote(String s) => s.contains(' ') ? '"$s"' : s;
  return [
    if (q.text.trim().isNotEmpty) q.text.trim(),
    for (final phrase in q.phrases) '"$phrase"',
    for (final word in q.exclude) '-${quote(word)}',
    for (final f in q.filters)
      "${f.negate ? '-' : ''}${f.field}:${f.values.map(quote).join(',')}",
  ].join(' ');
}

RegExp _boundary(List<String> terms) => RegExp(
  r'(^|[^\p{L}\p{N}])(' + terms.map(RegExp.escape).join('|') + ')',
  caseSensitive: false,
  unicode: true,
);
typedef HighlightSegment = ({String text, bool hit});
List<HighlightSegment> highlightMatches(String text, Iterable<String> terms) {
  final clean =
      terms.map((s) => s.trim()).where((s) => s.isNotEmpty).toSet().toList()
        ..sort((a, b) => b.length.compareTo(a.length));
  if (clean.isEmpty || text.isEmpty) return [(text: text, hit: false)];
  final out = <HighlightSegment>[];
  var last = 0;
  for (final m in _boundary(clean).allMatches(text)) {
    final start = m.start + m[1]!.length;
    if (start > last) out.add((text: text.substring(last, start), hit: false));
    out.add((text: m[2]!, hit: true));
    last = m.end;
  }
  if (last < text.length) out.add((text: text.substring(last), hit: false));
  return out;
}
