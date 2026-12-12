import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  const a = SuggestionItem<int>(
        'a',
        Text('Alpha'),
        meta: Text('First'),
        data: 1,
      ),
      b = SuggestionItem<int>('b', Text('Beta'), data: 2);
  testWidgets(
    'autocomplete debounces, ignores late success and failure and clears short queries',
    (tester) async {
      final requests = <String, Completer<List<SuggestionItem<int>>>>{};
      Future<List<SuggestionItem<int>>> search(String q) =>
          (requests[q] = Completer()).future;
      String value = '';
      await tester.pumpWidget(
        host(
          StatefulBuilder(
            builder: (context, update) => SearchAutocomplete<int>(
              value: value,
              onChange: (v) => update(() => value = v),
              onSearch: search,
              onSelect: (_) {},
              minChars: 2,
            ),
          ),
        ),
      );
      Future<void> type(String text) async {
        await tester.enterText(find.byType(TextField), text);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 200));
      }

      await type('a');
      expect(requests, isEmpty);
      await tester.enterText(find.byType(TextField), 'xx');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      await type('ab');
      expect(requests.keys, ['ab']);
      await type('abc');
      await type('abcd');
      requests['abcd']!.complete([b]);
      await tester.pump();
      await tester.pump();
      expect(find.text('Beta'), findsOneWidget);
      requests['abc']!.completeError(StateError('stale'));
      await tester.pump();
      requests['ab']!.complete([a]);
      await tester.pump();
      await tester.pump();
      expect(find.text('Beta'), findsOneWidget);
      expect(find.text('Alpha'), findsNothing);
      await type('xy');
      requests['xy']!.completeError(StateError('unavailable'));
      await tester.pump();
      await tester.pump();
      expect(find.text('Beta'), findsNothing);
      await type('xyy');
      await type('x');
      requests['xyy']!.complete([a]);
      await tester.pump();
      await tester.pump();
      expect(find.text('Alpha'), findsNothing);
    },
  );
  testWidgets(
    'autocomplete wraps keyboard selection, handles Escape, controlled shrink and pointer choice',
    (tester) async {
      final chosen = <int>[];
      Widget view(List<SuggestionItem<int>> list) => host(
        SearchAutocomplete<int>(
          value: 'q',
          onChange: (_) {},
          suggestions: list,
          onSelect: (v) => chosen.add(v.data!),
        ),
      );
      await tester.pumpWidget(view([a, b]));
      await tester.tap(find.byType(TextField));
      await tester.pump();
      Future<void> key(LogicalKeyboardKey code) async {
        await tester.sendKeyEvent(code);
        await tester.pump();
      }

      await key(LogicalKeyboardKey.arrowUp);
      expect(
        tester.widget<ListTile>(find.byKey(const ValueKey('b'))).selected,
        isTrue,
      );
      await tester.pumpWidget(view([a]));
      await key(LogicalKeyboardKey.enter);
      expect(chosen, isEmpty);
      await tester.pumpWidget(view([a, b]));
      await key(LogicalKeyboardKey.arrowDown);
      await key(LogicalKeyboardKey.enter);
      expect(chosen, [1]);
      await key(LogicalKeyboardKey.arrowUp);
      await key(LogicalKeyboardKey.escape);
      expect(find.text('Alpha'), findsNothing);
      await key(LogicalKeyboardKey.arrowDown);
      await tester.tap(find.text('Beta'));
      await tester.pump();
      expect(chosen, [1, 2]);
    },
  );
  testWidgets(
    'faceted search composes active pills, dismissible menus and controlled segments',
    (tester) async {
      String? picked;
      await tester.pumpWidget(
        host(
          FacetedSearchBar(
            children: [
              const FilterPill(
                label: Text('Tags'),
                active: true,
                child: Text('Blue'),
              ),
              SegmentedControl<String>(
                options: const {'a': Text('Open'), 'b': Text('Done')},
                value: 'a',
                onChange: (v) => picked = v,
              ),
            ],
          ),
        ),
      );
      await tester.tap(find.text('Tags'));
      await tester.pumpAndSettle();
      expect(find.text('Blue'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.text('Blue'), findsNothing);
      await tester.tap(find.text('Done'));
      await tester.pumpAndSettle();
      expect(picked, 'b');
    },
  );

  testWidgets(
    'faceted search pins its controls below a header while results scroll',
    (tester) async {
      await tester.pumpWidget(
        host(
          CustomScrollView(
            slivers: [
              const SliverToBoxAdapter(child: SizedBox(height: 100)),
              const FacetedSearchBar(
                topOffset: 42,
                children: [Text('Filter results')],
              ).pinned(),
              const SliverToBoxAdapter(child: SizedBox(height: 2000)),
            ],
          ),
        ),
      );
      await tester.drag(find.byType(CustomScrollView), const Offset(0, -500));
      await tester.pumpAndSettle();
      expect(tester.getTopLeft(find.text('Filter results')).dy, 42);
    },
  );
}
