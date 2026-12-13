import 'dart:js_interop';

import 'src/search.dart';
import 'src/search_query.dart';

@JS('MiniSearch')
extension type _Engine._(JSObject _) implements JSObject {
  external _Engine(JSAny options);
  external void add(JSAny row);
  external void discard(String id);
  external JSArray<JSObject> search(String text, JSAny options);
  external JSArray<JSObject> autoSuggest(String prefix, JSAny options);
}

/// Load MiniSearch's UMD build before creating an index. Original documents
/// stay in Dart so nested values and app-specific objects round trip intact.
class MiniSearchProvider implements ClientSearchProvider {
  const MiniSearchProvider({this.matchAll = true});
  final bool matchAll;
  @override
  String get name => 'minisearch';
  @override
  ClientIndex<T> createIndex<T extends SearchDoc>(
    Iterable<T> docs,
    SearchOptions<T> options,
  ) {
    final index = _MiniIndex(options, matchAll);
    docs.forEach(index.add);
    return index;
  }
}

class _MiniIndex<T extends SearchDoc> implements ClientIndex<T> {
  _MiniIndex(this.options, this.matchAll)
    : engine = _Engine(
        {
          'idField': options.idField,
          'fields': options.fields,
          'storeFields': <String>[],
        }.jsify()!,
      );
  final _Engine engine;
  final bool matchAll;
  final docs = <String, T>{};
  @override
  final SearchOptions<T> options;
  @override
  int get size => docs.length;
  String idOf(T doc) =>
      (doc[options.idField] ?? (throw ArgumentError('Missing id'))).toString();
  String extract(T doc, String field) =>
      options.extractField?.call(doc, field) ?? extractFieldText(doc, field);
  @override
  void add(T doc) {
    if (docs.containsKey(idOf(doc))) throw StateError('Duplicate document id');
    replace(doc);
  }

  @override
  void replace(T doc) {
    final id = idOf(doc);
    final row = {
      for (final f in options.fields) f: extract(doc, f),
      options.idField: id,
    }.jsify()!;
    if (docs.containsKey(id)) engine.discard(id);
    engine.add(row);
    docs[id] = doc;
  }

  @override
  void remove(String id) {
    if (docs.remove(id) != null) engine.discard(id);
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
    final text = query.text.trim();
    bool accepts(T doc) =>
        query.accepts(doc, options.fields.map((f) => extract(doc, f)));
    final hits = <SearchHit<T>>[];
    if (text.isEmpty) {
      for (final e in docs.entries) {
        if (accepts(e.value))
          hits.add((
            id: e.key,
            doc: e.value,
            score: 0.0,
            terms: <String>[],
            fields: <String>[],
          ));
      }
    } else {
      List<Map> ranked(String combine) => engine
          .search(
            text,
            {
              'prefix': options.prefix,
              'combineWith': combine,
              'boost': options.boost,
              if (options.fuzzy > 0) 'fuzzy': options.fuzzy,
            }.jsify()!,
          )
          .toDart
          .map((v) => v.dartify() as Map)
          .where((v) => accepts(docs[v['id']]!))
          .toList();
      var results = ranked(matchAll ? 'AND' : 'OR');
      if (matchAll && results.isEmpty) {
        final count = RegExp(
          r'[\p{L}\p{N}]+',
          unicode: true,
        ).allMatches(text).length;
        results = ranked('OR')
          ..removeWhere((r) => (r['queryTerms'] as List).length * 2 < count);
      }
      final needle = text.toLowerCase().replaceAll(RegExp(r'\s+'), ' ');
      for (final result in results) {
        final id = result['id'] as String, doc = docs[id]!;
        final phrase =
            needle.contains(' ') &&
            options.fields.any(
              (f) => extract(doc, f).toLowerCase().contains(needle),
            );
        hits.add((
          id: id,
          doc: doc,
          score: (result['score'] as num).toDouble() * (phrase ? 2.5 : 1.0),
          terms: List<String>.from(result['terms']),
          fields: (result['match'] as Map).values
              .cast<List>()
              .expand((v) => v.cast<String>())
              .toSet()
              .toList(),
        ));
      }
      if (needle.contains(' ')) {
        final ordered = hits.indexed.toList()
          ..sort((a, b) {
            final order = b.$2.score.compareTo(a.$2.score);
            return order == 0 ? a.$1.compareTo(b.$1) : order;
          });
        hits
          ..clear()
          ..addAll(ordered.map((e) => e.$2));
      }
    }
    return hits.take(query.limit ?? hits.length).toList();
  }

  @override
  List<String> suggest(String prefix, {int limit = 5}) => prefix.trim().isEmpty
      ? []
      : engine
            .autoSuggest(
              prefix,
              {
                'prefix': true,
                if (options.fuzzy > 0) 'fuzzy': options.fuzzy,
              }.jsify()!,
            )
            .toDart
            .take(limit)
            .map((v) => (v.dartify() as Map)['suggestion'] as String)
            .toList();
}
