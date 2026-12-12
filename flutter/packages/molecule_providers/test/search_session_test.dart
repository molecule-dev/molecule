import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

class Store extends StorageProvider {
  final readResult = Completer<String?>();
  final data = <String, String>{};
  @override
  Future<String?> read(String key) => readResult.future;
  @override
  Future<void> write(String key, String value) async {
    data[key] = value;
  }

  @override
  Future<void> remove(String key) async {
    data.remove(key);
  }

  @override
  Future<Set<String>> rawKeys() async => data.keys.toSet();
}

void main() {
  const one = {'id': '1', 'name': 'Red planet', 'type': 'rock'},
      two = {'id': '2', 'name': 'Red giant', 'type': 'star'};
  final index = const MemorySearch().createIndex<SearchDoc>(
    [one, two],
    const SearchOptions(
      idField: 'id',
      fields: ['name'],
      filterFields: ['type'],
    ),
  );
  const delay = Duration(milliseconds: 300);
  testWidgets(
    'search session mirrors filters and preserves fresh input across delayed restoration',
    (tester) async {
      final location = ValueNotifier(''), storage = Store();
      final session = SearchSession(
        index: index,
        onOpen: (_) {},
        storage: storage,
        rememberKey: 'q',
        location: location,
      );
      session.setQuery('red type:rock');
      storage.readResult.complete(
        jsonEncode({'q': 'old', 'at': DateTime.now().millisecondsSinceEpoch}),
      );
      await tester.pump(delay);
      expect(location.value, 'red type:rock');
      expect(session.hits.single.hit.doc, one);
      session.removeFilter(0);
      await tester.pump(delay);
      expect(session.hits, hasLength(2));
      expect(jsonDecode(storage.data['q']!)['q'], 'red');
      location.value = 'giant';
      expect(session.input.text, 'giant');
      expect(session.hits.single.hit.doc, two);
      session.clear();
      await tester.pump(delay);
      expect(storage.data, isEmpty);
      expect(location.value, isEmpty);
      session.dispose();
      location.dispose();
    },
  );
  testWidgets('search session restores only valid recent saved queries', (
    tester,
  ) async {
    for (final age in [0, 3600000]) {
      final storage = Store();
      final session = SearchSession(
        index: index,
        onOpen: (_) {},
        storage: storage,
        rememberKey: 'q',
      );
      storage.readResult.complete(
        jsonEncode({
          'q': 'planet',
          'at': DateTime.now().millisecondsSinceEpoch - age,
        }),
      );
      await tester.pump();
      expect(session.query, age == 0 ? 'planet' : '');
      session.dispose();
    }
  });
  testWidgets(
    'search session discards obsolete responses, prioritizes complete hits and deduplicates related results',
    (tester) async {
      final requests = <Completer<List<SearchDoc>>>[];
      final prefetched = <SearchDoc>[];
      final session = SearchSession(
        index: index,
        onOpen: (_) {},
        prefetch: prefetched.add,
        augment: (_) {
          final pending = Completer<List<SearchDoc>>();
          requests.add(pending);
          return pending.future;
        },
      );
      session.setQuery('red giant');
      await tester.pump(delay);
      session.setQuery('red planet');
      await tester.pump(delay);
      requests.last.complete([two, one, two]);
      await tester.pump();
      requests.first.complete([one]);
      await tester.pump();
      expect(session.hits.map((e) => e.hit.id), ['1', '2']);
      expect(session.hits.map((e) => e.related), [false, true]);
      expect(prefetched.last, two);
      session.setQuery('no matches');
      await tester.pump(delay);
      requests.last.complete([two]);
      await tester.pump();
      expect(session.hits.single.related, isTrue);
      session.dispose();
    },
  );
  testWidgets(
    'search dialog supports examples, highlights, keyboard navigation, activation and escape',
    (tester) async {
      final opened = <SearchDoc>[];
      final session = SearchSession(index: index, onOpen: opened.add);
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: QuickSearchDialog(
              session: session,
              placeholder: 'Find',
              emptyText: 'None',
              idleText: 'Idle',
              examples: const ['red'],
              view: (doc) => SearchResultView(
                href: doc['id'].toString(),
                title: doc['name'].toString(),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Idle'), findsOneWidget);
      await tester.tap(find.text('red'));
      await tester.pumpAndSettle();
      expect(find.byType(Highlight), findsNWidgets(2));
      await tester.tap(find.byType(TextField));
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowUp);
      expect(session.activeIndex, 1);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      expect(opened.single, session.hits.last.hit.doc);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pump();
      expect(session.query, isEmpty);
      await tester.pumpWidget(const SizedBox());
      session.dispose();
    },
  );
}
