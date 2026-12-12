import 'dart:math' as math;

import 'package:molecule_core/molecule_core.dart';

import 'search_query.dart';

const clientSearchBond = Bond<ClientSearchProvider>('client-search');

class SearchOptions<T extends SearchDoc> {
  const SearchOptions({
    required this.idField,
    required this.fields,
    this.filterFields,
    this.boost = const {},
    this.prefix = true,
    this.fuzzy = .2,
    this.extractField,
  });
  final String idField;
  final List<String> fields;
  final List<String>? filterFields;
  final Map<String, double> boost;
  final bool prefix;

  /// Maximum edit distance as a fraction of term length. Zero disables typos.
  final double fuzzy;
  final String Function(T, String)? extractField;
}

typedef SearchHit<T> = ({
  String id,
  double score,
  T doc,
  List<String> terms,
  List<String> fields,
});

abstract interface class ClientSearchProvider {
  String get name;
  ClientIndex<T> createIndex<T extends SearchDoc>(
    Iterable<T> docs,
    SearchOptions<T> options,
  );
}

abstract interface class ClientIndex<T extends SearchDoc> {
  SearchOptions<T> get options;
  int get size;
  List<SearchHit<T>> search(String text, {int? limit});
  List<SearchHit<T>> query(SearchQuery query);
  List<String> suggest(String prefix, {int limit = 5});
  void add(T doc);
  void replace(T doc);
  void remove(String id);
}

class MemorySearch implements ClientSearchProvider {
  const MemorySearch({this.matchAll = true});
  final bool matchAll;
  @override
  String get name => 'memory';
  @override
  ClientIndex<T> createIndex<T extends SearchDoc>(
    Iterable<T> docs,
    SearchOptions<T> options,
  ) => _Index(options, matchAll).._initialize(docs);
}

final _words = RegExp(r'[\p{L}\p{N}]+', unicode: true);
Set<String> _tokens(String s) =>
    _words.allMatches(s.toLowerCase()).map((m) => m[0]!).toSet();

bool _near(String a, String b, double fuzzy) {
  final x = a.runes.toList(), y = b.runes.toList();
  final max = (x.length * fuzzy).round();
  if (max == 0 || (x.length - y.length).abs() > max) return false;
  var prev = List<int>.generate(y.length + 1, (i) => i);
  for (var i = 1; i <= x.length; i++) {
    final next = [i];
    for (var j = 1; j <= y.length; j++) {
      next.add(
        math.min(
          prev[j - 1] + (x[i - 1] == y[j - 1] ? 0 : 1),
          1 + math.min(prev[j], next.last),
        ),
      );
    }
    if (next.reduce(math.min) > max) return false;
    prev = next;
  }
  return prev.last <= max;
}

class _Index<T extends SearchDoc> implements ClientIndex<T> {
  _Index(this.options, this.matchAll);
  @override
  final SearchOptions<T> options;
  final bool matchAll;
  final _docs = <String, T>{};
  final _postings = <String, Map<String, Set<String>>>{};
  final _indexed = <String, Set<String>>{};
  void _initialize(Iterable<T> docs) => docs.forEach(add);
  @override
  int get size => _docs.length;
  String _id(T doc) =>
      (doc[options.idField] ?? (throw ArgumentError('Missing id'))).toString();
  String _text(T doc, String field) =>
      options.extractField?.call(doc, field) ?? extractFieldText(doc, field);
  @override
  void add(T doc) {
    if (_docs.containsKey(_id(doc))) throw StateError('Duplicate document id');
    replace(doc);
  }

  @override
  void replace(T doc) {
    final id = _id(doc);
    final byField = {for (final f in options.fields) f: _tokens(_text(doc, f))};
    _dropTerms(id);
    _docs[id] = doc;
    _indexed[id] = {};
    for (final e in byField.entries) {
      for (final word in e.value) {
        _indexed[id]!.add(word);
        ((_postings[word] ??= {})[id] ??= {}).add(e.key);
      }
    }
  }

  void _dropTerms(String id) {
    for (final term in _indexed.remove(id) ?? const <String>{}) {
      final bucket = _postings[term]!..remove(id);
      if (bucket.isEmpty) _postings.remove(term);
    }
  }

  @override
  void remove(String id) {
    _docs.remove(id);
    _dropTerms(id);
  }

  @override
  List<SearchHit<T>> search(String text, {int? limit}) => query(
    parseQuery(
      text,
      filterFields: options.filterFields ?? options.fields,
      limit: limit,
    ),
  );

  @override
  List<SearchHit<T>> query(SearchQuery query) {
    final words = _tokens(query.text);
    final scores = <String, double>{};
    final matched = <String, Set<String>>{},
        terms = <String, Set<String>>{},
        fields = <String, Set<String>>{};
    for (final word in words) {
      for (final e in _postings.entries) {
        final quality = word == e.key
            ? 1.0
            : options.prefix && e.key.startsWith(word)
            ? 0.8
            : _near(word, e.key, options.fuzzy)
            ? 0.5
            : 0.0;
        if (quality == 0) continue;
        for (final item in e.value.entries) {
          final id = item.key;
          (matched[id] ??= {}).add(word);
          (terms[id] ??= {}).add(e.key);
          (fields[id] ??= {}).addAll(item.value);
          final boost = item.value.fold<double>(
            0,
            (sum, f) => sum + (options.boost[f] ?? 1),
          );
          scores[id] =
              (scores[id] ?? 0) +
              quality * boost * math.log(1 + size / e.value.length);
        }
      }
    }
    final hits = <SearchHit<T>>[];
    final needle = query.text.toLowerCase().trim().replaceAll(
      RegExp(r'\s+'),
      ' ',
    );
    for (final id in words.isEmpty ? _docs.keys : scores.keys) {
      final doc = _docs[id]!;
      final texts = options.fields.map((f) => _text(doc, f));
      if (!query.accepts(doc, texts)) continue;
      final phrase =
          needle.contains(' ') &&
          texts.any((s) => s.toLowerCase().contains(needle));
      hits.add((
        id: id,
        score: (scores[id] ?? 0.0) * (phrase ? 2.5 : 1.0),
        doc: doc,
        terms: terms[id]?.toList() ?? [],
        fields: fields[id]?.toList() ?? [],
      ));
    }
    if (words.isNotEmpty) {
      if (matchAll) {
        final all = hits.any((h) => matched[h.id]!.length == words.length);
        hits.removeWhere(
          (h) => matched[h.id]!.length * (all ? 1 : 2) < words.length,
        );
      }
      hits.sort((a, b) => b.score.compareTo(a.score));
    }
    return hits.take(query.limit ?? hits.length).toList();
  }

  @override
  List<String> suggest(String prefix, {int limit = 5}) {
    final parts = prefix.trim().toLowerCase().split(RegExp(r'\s+'));
    final last = parts.removeLast();
    if (last.isEmpty) return [];
    final matches =
        _postings.keys
            .where((s) => s.startsWith(last) || _near(last, s, options.fuzzy))
            .toList()
          ..sort(
            (a, b) => _postings[b]!.length.compareTo(_postings[a]!.length),
          );
    return matches
        .map((s) => [...parts, s].join(' '))
        .where(
          (s) =>
              parts.isEmpty ||
              search(s).any(
                (h) => parts.every((p) => h.terms.any((t) => t.startsWith(p))),
              ),
        )
        .take(limit)
        .toList();
  }
}
