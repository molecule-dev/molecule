import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart';

void main() {
  testWidgets(
    'thread counts all hidden descendants and preserves nested disclosure state by ID',
    (tester) async {
      final events = <(String, bool)>[];
      const comments = [
        ThreadComment(
          'root',
          author: Text('Author'),
          body: Text('<b>first</b>\nsecond'),
          score: 0,
          createdAt: 'Yesterday',
          children: [
            ThreadComment(
              'reply',
              author: Text('Reader'),
              body: Text('Reply body'),
              children: [
                ThreadComment(
                  'nested',
                  author: Text('Friend'),
                  body: Text('Child'),
                  children: [
                    ThreadComment(
                      'leaf',
                      author: Text('Guest'),
                      body: Text('Last'),
                    ),
                  ],
                ),
              ],
            ),
          ],
        ),
      ];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: ThreadTree(
                comments: comments,
                defaultCollapsedDepth: 1,
                onCollapse: (id, v) => events.add((id, v)),
              ),
            ),
          ),
        ),
      );
      expect(find.text('0 points'), findsOneWidget);
      expect(find.text('Yesterday'), findsOneWidget);
      expect(find.text('<b>first</b>\nsecond'), findsOneWidget);
      expect(find.text('2 hidden'), findsOneWidget);
      expect(find.text('Reply body'), findsNothing);
      Future<void> tap(String id) async {
        await tester.tap(find.byKey(ValueKey('thread-tree-toggle-$id')));
        await tester.pump();
      }

      await tap('reply');
      expect(find.text('1 hidden'), findsOneWidget);
      await tap('root');
      expect(find.text('3 hidden'), findsOneWidget);
      await tap('root');
      expect(find.text('Reply body'), findsOneWidget);
      expect(find.text('Child'), findsNothing);
      await tap('nested');
      expect(find.text('Last'), findsOneWidget);
      expect(events, [
        ('reply', false),
        ('root', true),
        ('root', false),
        ('nested', false),
      ]);
    },
  );
  testWidgets(
    'thread exposes rich bodies, reply targets, next vote state and independent leaf collapse',
    (tester) async {
      final events = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ThreadTree(
              defaultCollapsedDepth: double.infinity,
              comments: const [
                ThreadComment(
                  'leaf',
                  author: Text('A'),
                  body: Column(children: [Text('One'), Text('Two')]),
                  upvoted: true,
                ),
              ],
              onReply: events.add,
              onUpvote: (id, next) => events.add('$id:$next'),
            ),
          ),
        ),
      );
      await tester.tap(find.text('Reply'));
      await tester.tap(find.text('Upvote'));
      expect(events, ['leaf', 'leaf:false']);
      expect(find.text('Two'), findsOneWidget);
      await tester.tap(find.byTooltip('Collapse thread'));
      await tester.pump();
      expect(find.text('One'), findsNothing);
      expect(find.text('Reply'), findsNothing);
      expect(find.byTooltip('Expand 0 replies'), findsOneWidget);
    },
  );
}
