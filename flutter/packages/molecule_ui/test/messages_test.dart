import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
  routes: {'/room': (_) => const Text('Joined')},
);
void main() {
  testWidgets(
    'vote cluster supports toggling, controlled values and disabled actions',
    (tester) async {
      final votes = <ui.Vote>[];
      Widget view({ui.Vote? vote, bool disabled = false}) => host(
        ui.VoteCluster(
          score: 5,
          onVote: votes.add,
          myVote: vote,
          direction: Axis.horizontal,
          disabled: disabled,
        ),
      );
      await tester.pumpWidget(view());
      await tester.tap(find.byTooltip('Upvote'));
      await tester.pump();
      await tester.tap(find.byTooltip('Remove upvote'));
      await tester.pump();
      await tester.tap(find.byTooltip('Downvote'));
      await tester.pump();
      await tester.pumpWidget(view(vote: ui.Vote.up));
      await tester.tap(find.byTooltip('Downvote'));
      await tester.pump();
      expect(find.byTooltip('Remove upvote'), findsOneWidget);
      await tester.pumpWidget(view(disabled: true));
      await tester.tap(find.byIcon(Icons.arrow_upward));
      expect(votes, [ui.Vote.up, ui.Vote.none, ui.Vote.down, ui.Vote.down]);
    },
  );
  testWidgets(
    'emoji reactions toggle selected chips and add only the picked emoji',
    (tester) async {
      final added = <String>[], toggled = <String>[];
      await tester.pumpWidget(
        host(
          ui.EmojiReactions(
            const [ui.EmojiReaction('👍', 3, reactedByMe: true)],
            onToggle: toggled.add,
            onAdd: added.add,
            quickPicks: const ['🎉', '😄'],
            tooltip: (_) => 'Three people',
          ),
        ),
      );
      expect(
        tester.widget<FilterChip>(find.byType(FilterChip)).selected,
        isTrue,
      );
      expect(find.byTooltip('Three people'), findsOneWidget);
      await tester.tap(find.text('👍 3'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Add reaction'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('🎉'));
      await tester.pumpAndSettle();
      expect(toggled, ['👍']);
      expect(added, ['🎉']);
      expect(find.text('😄'), findsNothing);
    },
  );
  testWidgets(
    'presence attaches a labeled dot to the requested avatar corner',
    (tester) async {
      await tester.pumpWidget(
        host(
          const ui.AvatarWithPresence(
            corner: Alignment.topLeft,
            dotSize: 12,
            status: ui.PresenceStatus.busy,
            child: CircleAvatar(),
          ),
        ),
      );
      expect(find.bySemanticsLabel('busy'), findsOneWidget);
      final dot = find.byType(ui.PresenceDot);
      expect(
        tester.getTopLeft(dot),
        tester.getTopLeft(find.byType(CircleAvatar)),
      );
      expect(tester.getSize(dot), const Size.square(12));
      await tester.pumpWidget(
        host(const ui.AvatarWithPresence(child: CircleAvatar())),
      );
      expect(dot, findsNothing);
    },
  );
  testWidgets(
    'typing indicator pulses, respects reduced motion and can be hidden',
    (tester) async {
      Widget view({bool reduced = false, bool visible = true}) => host(
        MediaQuery(
          data: MediaQueryData(disableAnimations: reduced),
          child: ui.TypingIndicator(visible: visible),
        ),
      );
      await tester.pumpWidget(view());
      final dots = find.descendant(
        of: find.byType(ui.TypingIndicator),
        matching: find.byType(Opacity),
      );
      expect(dots, findsNWidgets(3));
      expect(find.bySemanticsLabel('Typing…'), findsOneWidget);
      final before = tester.widget<Opacity>(dots.first).opacity;
      await tester.pump(const Duration(milliseconds: 300));
      expect(tester.widget<Opacity>(dots.first).opacity, isNot(before));
      await tester.pumpWidget(view(reduced: true));
      expect(
        tester.widgetList<Opacity>(dots).every((o) => o.opacity == 1),
        isTrue,
      );
      await tester.pumpWidget(view(visible: false));
      expect(dots, findsNothing);
    },
  );
  testWidgets(
    'message preview derives initials, announces unread state and opens its route',
    (tester) async {
      await tester.pumpWidget(
        host(
          const ui.MessagePreview(
            name: 'Ada Jane Doe',
            preview: Text('Hello'),
            timestamp: Text('Now'),
            presence: ui.PresenceStatus.away,
            active: true,
            channelIcon: Icon(Icons.chat),
            unread: 2,
            to: '/room',
          ),
        ),
      );
      expect(find.text('AJ'), findsOneWidget);
      expect(find.byIcon(Icons.chat), findsOneWidget);
      expect(tester.widget<ListTile>(find.byType(ListTile)).selected, isTrue);
      expect(tester.widget<Text>(find.text('2')).semanticsLabel, '2 unread');
      expect(
        tester.widget<ui.PresenceDot>(find.byType(ui.PresenceDot)).status,
        ui.PresenceStatus.away,
      );
      await tester.tap(find.text('Hello'));
      await tester.pumpAndSettle();
      expect(find.text('Joined'), findsOneWidget);
    },
  );
  testWidgets(
    'message list aligns self, renders file and thread actions and handles empty data',
    (tester) async {
      final actions = <String>[];
      final item = ui.MessageData(
        'one',
        author: const ui.MessageAuthor('a', 'Joe'),
        body: const Text('Hello'),
        timestamp: const Text('Today'),
        attachments: ui.MessageAttachments([
          ui.MessageAttachment(
            'file',
            'Notes',
            size: '5 KB',
            action: TextButton(
              onPressed: () => actions.add('file'),
              child: const Text('Read'),
            ),
          ),
        ]),
        reactions: ui.MessageReactions(
          const [ui.EmojiReaction('👍', 1)],
          onToggle: actions.add,
          onAdd: () => actions.add('add'),
        ),
        thread: ui.ThreadIndicator(
          1,
          lastReplyAt: const Text('Now'),
          onOpen: () => actions.add('thread'),
        ),
      );
      await tester.pumpWidget(
        host(
          ui.MessageList(
            [item],
            selfAuthorId: 'a',
            dateSeparator: (_, _) => const Text('Monday'),
          ),
        ),
      );
      expect(
        tester.getCenter(find.byType(CircleAvatar)).dx,
        greaterThan(tester.getCenter(find.text('Hello')).dx),
      );
      for (final text in ['Joe', 'Notes', '5 KB', 'Today', 'Monday', 'Now']) {
        expect(find.text(text), findsOneWidget);
      }
      await tester.tap(find.text('Read'));
      await tester.tap(find.text('👍 1'));
      await tester.tap(find.byTooltip('Add reaction'));
      await tester.tap(find.text('1 reply'));
      expect(actions, ['file', '👍', 'add', 'thread']);
      await tester.pumpWidget(host(ui.MessageBubble(item, showMeta: false)));
      expect(find.byType(ui.MessageMeta), findsNothing);
      await tester.pumpWidget(
        host(const ui.MessageList([], emptyState: Text('Empty'))),
      );
      expect(find.text('Empty'), findsOneWidget);
    },
  );
  testWidgets(
    'message composer trims, guards empty submits, supports Ctrl+Enter and clears on send',
    (tester) async {
      final sent = <String>[];
      Widget view({bool disabled = false, bool shortcut = true}) => host(
        ui.MessageComposer(
          onSubmit: sent.add,
          disabled: disabled,
          submitOnEnter: shortcut,
        ),
      );
      await tester.pumpWidget(view());
      final field = find.byType(TextField);
      await tester.enterText(field, '   ');
      await tester.pump();
      expect(
        tester.widget<TextButton>(find.byType(TextButton)).onPressed,
        isNull,
      );
      await tester.enterText(field, '  Hello  ');
      await tester.pump();
      Future<void> trigger() async {
        await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await tester.sendKeyEvent(LogicalKeyboardKey.enter);
        await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await tester.pump();
      }

      await trigger();
      expect(sent, ['Hello']);
      expect(tester.widget<TextField>(field).controller!.text, isEmpty);
      await tester.pumpWidget(view(shortcut: false));
      await tester.enterText(field, 'Next');
      await tester.pump();
      await trigger();
      expect(sent, ['Hello']);
      await tester.tap(find.text('Send'));
      await tester.pump();
      expect(sent, ['Hello', 'Next']);
      await tester.pumpWidget(view(disabled: true));
      expect(tester.widget<TextField>(field).enabled, isFalse);
    },
  );
}
