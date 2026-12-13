import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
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

  test('hash query helpers parse encoded queries, legacy anchors, malformed escapes and history writes', () {
    expect(readHashQuery(''), (query: '', legacy: false));
    expect(readHashQuery('#q=user%20feedback'), (
      query: 'user feedback',
      legacy: false,
    ));
    expect(readHashQuery('#q=hello+world'), (
      query: 'hello world',
      legacy: false,
    ));
    expect(readHashQuery('#q=%E0%A4%A'), (query: '', legacy: false));
    expect(readHashQuery('#auth', legacyField: 'category'), (
      query: 'category:auth',
      legacy: true,
    ));
    expect(readHashQuery('#auth'), (query: '', legacy: false));
    expect(readHashQuery('#foo=bar', legacyField: 'category'), (
      query: '',
      legacy: false,
    ));
    expect(hashForQuery('   '), '');
    expect(hashForQuery('category:auth'), '#q=category%3Aauth');

    final loc = ValueHashLocation('#auth');
    writeHashQuery('category:auth', location: loc, mode: HashWriteMode.replace);
    expect(loc.hash, '#q=category%3Aauth');
    expect(loc.history, ['#q=category%3Aauth']);

    writeHashQuery('payments', location: loc, mode: HashWriteMode.push);
    expect(loc.hash, '#q=payments');
    expect(loc.canGoBack, isTrue);
    expect(loc.back(), isTrue);
    expect(loc.hash, '#q=category%3Aauth');
    expect(loc.forward(), isTrue);
    expect(loc.hash, '#q=payments');
    loc.dispose();
  });

  testWidgets(
    'headless search controllers rebuild only on doc identity change, support browse mode, debounce, lazy docs and keyboard navigation',
    (tester) async {
      final docsA = [one, two];
      const opts = SearchOptions<SearchDoc>(
        idField: 'id',
        fields: ['name'],
        filterFields: ['type'],
      );
      final indexCtrl = ClientSearchIndexController<SearchDoc>(
        docs: docsA,
        options: opts,
        provider: const MemorySearch(),
      );
      expect(indexCtrl.buildCount, 1);
      // Same list identity with fresh options literal must not rebuild.
      indexCtrl.update(
        docsA,
        options: const SearchOptions<SearchDoc>(
          idField: 'id',
          fields: ['name'],
        ),
      );
      expect(indexCtrl.buildCount, 1);
      // New list identity triggers rebuild.
      indexCtrl.update([one]);
      expect(indexCtrl.buildCount, 2);
      expect(indexCtrl.index!.size, 1);
      indexCtrl.dispose();

      // ClientSearchController: browse mode + debounce
      final searchCtrl = ClientSearchController<SearchDoc>(
        index: index,
        debounce: const Duration(milliseconds: 120),
      );
      expect(searchCtrl.active, isFalse);
      expect(searchCtrl.hits, hasLength(2)); // browse mode
      searchCtrl.setQuery('planet');
      expect(searchCtrl.pending, isTrue);
      expect(searchCtrl.hits, hasLength(2)); // debounced
      await tester.pump(const Duration(milliseconds: 130));
      expect(searchCtrl.pending, isFalse);
      expect(searchCtrl.hits.single.doc, one);
      searchCtrl.clear();
      await tester.pump(const Duration(milliseconds: 130));
      expect(searchCtrl.hits, hasLength(2));
      searchCtrl.dispose();

      // LazyDocsController: stale-load fencing and error resilience
      final firstLoad = Completer<List<SearchDoc>>();
      final initialList = [one];
      final lazy = LazyDocsController<SearchDoc>(
        initial: initialList,
        load: () => firstLoad.future,
        idleDelay: const Duration(milliseconds: 50),
      );
      expect(lazy.docs, initialList);
      await tester.pump(const Duration(milliseconds: 60));
      expect(lazy.isLoading, isTrue);
      // Switch initial before first load settles — stale load must be ignored.
      final secondInitial = [two];
      lazy.update(secondInitial, load: () async => [two, one]);
      firstLoad.complete([one, two]);
      await tester.pump();
      expect(lazy.docs, secondInitial);
      await tester.pump(const Duration(milliseconds: 60));
      expect(lazy.isLoaded, isTrue);
      expect(lazy.docs, [two, one]);
      // Failed load keeps initial docs silently.
      final failing = LazyDocsController<SearchDoc>(
        initial: [one],
        load: () async => throw StateError('offline'),
        idleDelay: Duration.zero,
      );
      await tester.pump();
      expect(failing.docs, [one]);
      expect(failing.lastError, isA<StateError>());
      lazy.dispose();
      failing.dispose();

      // ListNavigationController: arrows, Home/End, loop, count clamping, Tab & Enter
      final selected = <int>[];
      var escaped = 0;
      final nav = ListNavigationController(
        count: 3,
        selectOnTab: true,
        selectFirstOnEnter: true,
        onSelect: selected.add,
        onEscape: () => escaped++,
      );
      final node = FocusNode();
      // Enter with activeIndex == -1 and selectFirstOnEnter picks 0
      nav.handleKey(
        node,
        const KeyDownEvent(
          physicalKey: PhysicalKeyboardKey.enter,
          logicalKey: LogicalKeyboardKey.enter,
          timeStamp: Duration.zero,
        ),
      );
      expect(selected, [0]);
      nav.handleKey(
        node,
        const KeyDownEvent(
          physicalKey: PhysicalKeyboardKey.end,
          logicalKey: LogicalKeyboardKey.end,
          timeStamp: Duration.zero,
        ),
      );
      expect(nav.activeIndex, 2);
      // Shrink count -> activeIndex clamps to 1
      nav.setCount(2);
      expect(nav.activeIndex, 1);
      // ArrowDown loops to 0
      nav.handleKey(
        node,
        const KeyDownEvent(
          physicalKey: PhysicalKeyboardKey.arrowDown,
          logicalKey: LogicalKeyboardKey.arrowDown,
          timeStamp: Duration.zero,
        ),
      );
      expect(nav.activeIndex, 0);
      // Tab selects current item
      nav.handleKey(
        node,
        const KeyDownEvent(
          physicalKey: PhysicalKeyboardKey.tab,
          logicalKey: LogicalKeyboardKey.tab,
          timeStamp: Duration.zero,
        ),
      );
      expect(selected, [0, 0]);
      nav.handleKey(
        node,
        const KeyDownEvent(
          physicalKey: PhysicalKeyboardKey.escape,
          logicalKey: LogicalKeyboardKey.escape,
          timeStamp: Duration.zero,
        ),
      );
      expect(escaped, 1);
      node.dispose();
      nav.dispose();
    },
  );

  testWidgets(
    'search session supports browse mode, Unicode wordsOf tokenization, Cancellation fencing, 300ms debounced prefetch and syncUrl hash history',
    (tester) async {
      // Unicode wordsOf tokenization
      expect(wordsOf(parseQuery('Café-Crème "über fast" café')), [
        'café',
        'crème',
        'über',
        'fast',
      ]);

      final hashLoc = ValueHashLocation('#rock');
      final prefetched = <SearchDoc>[];
      final cancelledSignals = <bool>[];
      final signals = <Cancellation>[];
      final pending = <Completer<List<SearchDoc>>>[];
      final opened = <SearchDoc>[];

      final session = SearchSession<SearchDoc>(
        index: index,
        onOpen: opened.add,
        browseMode: true,
        prefetch: prefetched.add,
        prefetchDelay: const Duration(milliseconds: 300),
        hashLocation: hashLoc,
        syncUrl: true,
        legacyHashField: 'type',
        augmentWithSignal: (q, signal) {
          signals.add(signal);
          signal.cancelled.then((_) => cancelledSignals.add(true));
          final c = Completer<List<SearchDoc>>();
          pending.add(c);
          return c.future;
        },
      );

      // Legacy anchor rewritten immediately to #q=type%3Arock
      expect(session.query, 'type:rock');
      expect(hashLoc.hash, '#q=type%3Arock');
      expect(session.hits.single.hit.doc, one);

      // Clear enters browse mode (returns all docs)
      session.clear();
      expect(session.active, isFalse);
      expect(session.hits, hasLength(2));

      // Query triggers debounced prefetch (300ms) and Cancellation fencing
      session.setQuery('red planet');
      expect(prefetched, isEmpty); // Not yet prefetched before 300ms
      await tester.pump(const Duration(milliseconds: 260));
      expect(pending, hasLength(1));
      expect(signals.first.isCancelled, isFalse);
      // Changing query cancels previous Cancellation token and resets prefetch timer
      session.setQuery('red giant');
      await tester.pump();
      expect(signals.first.isCancelled, isTrue);
      expect(prefetched, isEmpty);
      // After 300ms prefetch fires for top ranked hit
      await tester.pump(const Duration(milliseconds: 320));
      expect(prefetched, contains(two));
      // Stale response for first query ignored even if completed late
      pending.first.complete([one]);
      await tester.pump();
      expect(session.hits.first.hit.doc, two);

      // Hash sync pushed new entry, open commits, Back restores prior query
      expect(hashLoc.hash, '#q=red%20giant');
      session.open(0);
      expect(opened.single, two);
      expect(hashLoc.back(), isTrue);
      expect(session.query, 'type:rock');
      session.dispose();
      hashLoc.dispose();
    },
  );
}
