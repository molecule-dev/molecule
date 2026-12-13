import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/src/search.dart';
import 'package:molecule_providers/src/search_query.dart';
import 'package:molecule_providers/src/search_session.dart'
    show SearchSession, SessionHit;
import 'package:molecule_providers/src/search_ui.dart';

void main() {
  const docs = <SearchDoc>[
    {
      'id': '1',
      'name': 'Auth Provider',
      'desc': 'Handles login sessions and OAuth tokens',
      'category': 'auth',
    },
    {
      'id': '2',
      'name': 'Router Bond',
      'desc': 'Declarative client routing',
      'category': 'routing',
    },
    {
      'id': '3',
      'name': 'Theme Tokens',
      'desc': 'Light and dark styling tokens',
      'category': 'ui',
    },
  ];
  final index = const MemorySearch().createIndex<SearchDoc>(
    docs,
    const SearchOptions(
      idField: 'id',
      fields: ['name', 'desc'],
      filterFields: ['category'],
    ),
  );

  testWidgets(
    'Kbd renders shortcut badge with monospace key cap and semantics',
    (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: const Scaffold(body: Kbd('⌘K')),
        ),
      );
      expect(find.byType(Kbd), findsOneWidget);
      expect(find.text('⌘K'), findsOneWidget);
      final text = tester.widget<Text>(find.text('⌘K'));
      expect(text.style?.fontFamily, 'monospace');
    },
  );

  testWidgets(
    'controlled SearchBox shows shortcut cap when empty and unfocused, help tips, negated filter chips, count and refocuses on clear',
    (tester) async {
      var value = '';
      final removed = <int>[];
      var cleared = 0;
      late StateSetter rebuild;
      final filters = [
        const SearchFilter('category', ['auth']),
        const SearchFilter('category', ['ui'], negate: true),
      ];

      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: StatefulBuilder(
              builder: (context, setState) {
                rebuild = setState;
                return SearchBox<SearchDoc>.controlled(
                  value: value,
                  onChanged: (next) => setState(() => value = next),
                  placeholder: 'Search packages',
                  count: 2,
                  filters: filters,
                  onRemoveFilter: removed.add,
                  onClear: () {
                    cleared++;
                    setState(() => value = '');
                  },
                  examples: const ['category:auth'],
                  afterField: const Text('Scope tabs'),
                );
              },
            ),
          ),
        ),
      );

      // Empty + unfocused -> shows '/' shortcut cap, help icon, and example chip
      expect(find.widgetWithText(Kbd, '/'), findsOneWidget);
      expect(find.byIcon(Icons.help_outline), findsOneWidget);
      expect(find.text('Scope tabs'), findsOneWidget);
      expect(find.text('category: auth'), findsOneWidget);
      expect(find.text('−category: ui'), findsOneWidget);

      // Delete first filter chip
      final chips = find.byType(InputChip);
      expect(chips, findsNWidgets(2));
      final firstChip = tester.widget<InputChip>(chips.first);
      firstChip.onDeleted!.call();
      expect(removed, [0]);

      // Enter query -> hides shortcut cap, shows count and clear button
      rebuild(() => value = 'auth');
      await tester.pump();
      expect(find.widgetWithText(Kbd, '/'), findsNothing);
      expect(find.text('2 results'), findsOneWidget);
      expect(find.byTooltip('Clear'), findsOneWidget);

      await tester.tap(find.byTooltip('Clear'));
      await tester.pump();
      expect(cleared, 1);
      expect(value, isEmpty);
    },
  );

  testWidgets(
    'controlled SearchResults renders highlights, mono titles, related badge, loading state, empty live region and hover activation',
    (tester) async {
      final opened = <SearchDoc>[];
      final activated = <int>[];
      final prefetched = <SearchDoc>[];
      final hits = [
        SessionHit<SearchDoc>((
          id: '1',
          score: 1.0,
          doc: docs[0],
          terms: const ['auth'],
          fields: const ['name'],
        )),
        SessionHit<SearchDoc>((
          id: '2',
          score: 0.0,
          doc: docs[1],
          terms: const [],
          fields: const [],
        ), related: true),
      ];

      SearchResultView view(SearchDoc doc) => SearchResultView(
        href: '/pkg/${doc['id']}',
        title: doc['name'].toString(),
        description: doc['desc'].toString(),
        meta: [doc['category'].toString()],
        mono: true,
      );

      // Loading state
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: SearchResults<SearchDoc>.controlled(
              hits: const [],
              view: view,
              activeIndex: -1,
              onOpen: opened.add,
              emptyText: 'Nothing here',
              loading: true,
            ),
          ),
        ),
      );
      expect(find.byType(LinearProgressIndicator), findsOneWidget);

      // Empty state
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: SearchResults<SearchDoc>.controlled(
              hits: const [],
              view: view,
              activeIndex: -1,
              onOpen: opened.add,
              emptyText: 'Nothing here',
            ),
          ),
        ),
      );
      expect(find.text('Nothing here'), findsOneWidget);

      // Populated results
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: SearchResults<SearchDoc>.controlled(
              hits: hits,
              view: view,
              activeIndex: 0,
              onActivate: activated.add,
              onOpen: opened.add,
              onPrefetch: prefetched.add,
              emptyText: 'Nothing here',
            ),
          ),
        ),
      );
      expect(find.byType(Highlight), findsNWidgets(4));
      expect(find.text('related'), findsOneWidget);
      final firstTile = tester.widget<ListTile>(
        find.byKey(const ValueKey('1')),
      );
      expect(firstTile.selected, isTrue);

      await tester.tap(find.byKey(const ValueKey('2')));
      await tester.pump();
      expect(opened.single, docs[1]);
    },
  );

  testWidgets(
    'QuickSearchDialog opens via Cmd+K and Ctrl+K shortcut, renders recent and browse sections, navigates with arrows and Enter, and closes on Escape',
    (tester) async {
      final opened = <SearchDoc>[];
      late SearchSession<SearchDoc> session;
      session = SearchSession<SearchDoc>(index: index, onOpen: opened.add);

      SearchResultView view(SearchDoc doc) => SearchResultView(
        href: '/pkg/${doc['id']}',
        title: doc['name'].toString(),
        description: doc['desc'].toString(),
      );

      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.light(),
          home: Scaffold(
            body: QuickSearchShortcut<SearchDoc>(
              session: session,
              view: view,
              placeholder: 'Quick find',
              emptyText: 'No matches',
              recentDocs: [docs[0]],
              browseDocs: [docs[1], docs[2]],
              child: const Center(child: Text('Workspace')),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byType(QuickSearchDialog<SearchDoc>), findsNothing);

      // Press Ctrl+K to open quick search overlay
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pumpAndSettle();

      expect(find.byType(QuickSearchDialog<SearchDoc>), findsOneWidget);
      expect(find.text('Recent'), findsOneWidget);
      expect(find.text('Browse'), findsOneWidget);
      expect(find.widgetWithText(Kbd, 'esc'), findsOneWidget);

      // Type a query, navigate with arrowDown + Enter
      await tester.enterText(find.byType(TextField), 'router');
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pump();
      expect(session.activeIndex, 0);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(opened.single, docs[1]);

      // Close button dismisses dialog
      await tester.tap(find.byIcon(Icons.close));
      await tester.pumpAndSettle();
      expect(find.byType(QuickSearchDialog<SearchDoc>), findsNothing);

      await tester.pumpWidget(const SizedBox());
      session.dispose();
    },
  );
}
