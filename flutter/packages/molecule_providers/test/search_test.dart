import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('query syntax round trips quotes, grouped facets and unknown fields', () {
    const text =
        'http:thing dart "full text" -"old draft" -draft type:"web app",cli -tag:tmp*';
    final q = parseQuery(text, filterFields: ['type', 'tag']);
    expect(q.raw, text);
    expect(q.text, 'http:thing dart');
    expect(q.phrases, ['full text']);
    expect(q.exclude, ['old draft', 'draft']);
    expect(q.filters.first.values, ['web app', 'cli']);
    expect(q.filters.last.negate, isTrue);
    expect(formatQuery(q), text);
    expect(
      q.accepts(
        {
          'type': ['CLI'],
          'tag': 'Tmp-1',
        },
        ['full text'],
      ),
      isFalse,
    );
    expect(q.accepts({'type': 'web app'}, ['full text redrafted']), isTrue);
    expect(q.accepts({'type': 'web app'}, ['full text drafting']), isFalse);
    expect(parseQuery('"open quote').phrases, ['open quote']);
    expect(parseQuery('tag: ""').filters, isEmpty);
  });
  test('Unicode highlighting prefers the longest literal at word starts', () {
    const text = 'Привет привет! смир мир C++';
    final parts = highlightMatches(text, ['при', 'привет', 'мир', 'C++', '']);
    expect(parts.map((p) => p.text).join(), text);
    expect(parts.where((p) => p.hit).map((p) => p.text), [
      'Привет',
      'привет',
      'мир',
      'C++',
    ]);
  });
  searchContract(const MemorySearch(), const MemorySearch(matchAll: false));
}

void searchContract(
  ClientSearchProvider provider,
  ClientSearchProvider anyTerm,
) {
  test('bonded index ranks, suggests, filters and removes stale postings', () {
    bond(clientSearchBond, provider);
    addTearDown(reset);
    final docs = <SearchDoc>[
      {
        'id': 1,
        'name': 'Dart language',
        'body': 'new edition',
        'tags': ['Web', 'mobile'],
      },
      {
        'id': 2,
        'name': 'Native tooling',
        'body': ['language', 'Dart'],
        'tags': ['cli'],
      },
      {'id': 3, 'name': 'Native English'},
    ];
    final index = getProvider(clientSearchBond).createIndex(
      docs,
      const SearchOptions<SearchDoc>(
        idField: 'id',
        fields: ['name', 'body'],
        filterFields: ['tags'],
        boost: {'name': 3},
      ),
    );
    expect(index.size, 3);
    expect(index.search('').map((h) => h.id), ['1', '2', '3']);
    expect(index.search('tags:cli').single.doc, docs[1]);
    expect(index.search('dar tags:mo* -tags:cli').single.id, '1');
    expect(index.search('"Dart language"').single.id, '1');
    final first = index.search('dart language', limit: 1).single;
    expect(first.id, '1');
    expect(first.score, greaterThan(0));
    expect(first.fields, ['name']);
    expect(first.terms, ['dart', 'language']);
    expect(index.search('languge'), hasLength(2));
    expect(index.search('dart native').single.id, '2');
    expect(index.search('dart missing'), hasLength(2));
    expect(index.search('dart missing absent'), isEmpty);
    expect(index.suggest('lan'), ['language']);
    expect(index.suggest('  '), isEmpty);
    expect(() => index.add(docs.first), throwsStateError);
    index.replace({'id': 1, 'name': 'French'});
    expect(index.search('dart').single.id, '2');
    index.remove('2');
    index.remove('missing');
    expect(index.suggest('lan'), isEmpty);
    expect(index.search('french').single.id, '1');
    index.add(docs[1]);
    expect(index.size, 3);
  });
  test('custom extraction, exact terms and OR mode are configurable', () {
    final index = anyTerm.createIndex(
      <SearchDoc>[
        {'id': 1, 'label': 'One'},
        {'id': 2, 'label': 'Two'},
      ],
      SearchOptions<SearchDoc>(
        idField: 'id',
        fields: ['name'],
        prefix: false,
        fuzzy: 0,
        extractField: (d, f) => d['label'] as String,
      ),
    );
    expect(index.search('on'), isEmpty);
    expect(index.search('one two three'), hasLength(2));
    expect(index.query(const SearchQuery('two', limit: 0)), isEmpty);
  });
}
