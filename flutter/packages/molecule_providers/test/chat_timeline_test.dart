import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('IDE timeline orders stable ties, removes persisted commit duplicates and separates the queue', () {
    final input = [
      ChatMessage('stream', 'assistant', '', timestamp: 0, streaming: true),
      ChatMessage('user', 'user', 'ask', timestamp: 3),
      ChatMessage(
        'hidden',
        'user',
        'hidden',
        timestamp: 1,
        queued: true,
        metadata: {'hidden': true},
      ),
      ChatMessage('queued', 'user', 'waiting', timestamp: 2, queued: true),
      ChatMessage(
        'saved',
        'assistant',
        '',
        timestamp: 2,
        metadata: {
          'commitRecord': {'hash': 'abc'},
        },
      ),
    ];
    final result = ChatTimeline(
      input,
      systemCard: (e, id, t) => e,
      cards: const [
        ChatCard(ChatCardKind.tip, 'tip', 3, {}),
        ChatCard(ChatCardKind.commit, 'duplicate', 1, {'hash': 'abc'}),
        ChatCard(ChatCardKind.activity, 'task', 3, {
          'activity': {'status': 'failed'},
        }),
        ChatCard(ChatCardKind.commit, 'new', 3, {
          'hash': 'def',
          'status': 'error',
        }),
      ],
    );
    expect(result.entries.map((e) => e.message?.id ?? e.card!.id), [
      'saved',
      'user',
      'new',
      'task',
      'tip',
      'stream',
    ]);
    expect(result.queued.single.id, 'queued');
    expect(result.entries.map((e) => e.stamp?.alwaysShown), [
      false,
      true,
      true,
      true,
      false,
      null,
    ]);
    expect(result.entries[1].stamp!.header, isTrue);
    expect(input.first.id, 'stream');
  });
  test('IDE timeline suppresses only matching live limits and restores stale anonymous notices', () {
    ChatTimeline render(bool anonymous) => ChatTimeline(
      [
        for (final name in ['plain', 'help', 'skillsLoaded', 'ignored'])
          ChatMessage(
            name,
            'assistant',
            '',
            timestamp: 1,
            metadata: {
              'cardEvent': {'name': name},
            },
          ),
      ],
      systemCard: (e, id, t) => id == 'ignored'
          ? null
          : {
              'coversLimitType': 'daily',
              if (id != 'plain') 'variant': id,
              'text': 'notice',
              'critical': true,
            },
      error: 'limit',
      errorMeta: {'requiresSignup': true, 'limitType': 'daily'},
      anonymous: anonymous,
    );
    final guest = render(true);
    expect(guest.entries.map((e) => e.card!.id), ['help', 'skillsLoaded']);
    expect(guest.entries.first.stamp, isNull);
    expect(guest.entries.last.stamp!.centered, isTrue);
    final restored = render(false);
    expect(restored.entries.first.stamp, (
      id: 'plain',
      timestamp: 1,
      header: false,
      centered: true,
      alwaysShown: true,
    ));
  });
  test('IDE work tray responds to overlays and the most recent request for user input', () {
    final request = ChatMessage(
      'tool',
      'assistant',
      '',
      timestamp: 5,
      toolCalls: [
        {
          'output': {'status': 'awaiting_response'},
        },
      ],
      blocks: [
        {'type': 'verification', 'status': 'error'},
      ],
    );
    expect(TimelineEntry.message(request).stamp!.alwaysShown, isTrue);
    expect(ChatTimeline.planAwaitingUser([request]), isTrue);
    expect(
      ChatTimeline.planAwaitingUser([
        request,
        ChatMessage('answer', 'user', 'ok', timestamp: 7),
      ]),
      isFalse,
    );
    expect(ChatTimeline.workVisible(), isFalse);
    expect(ChatTimeline.workVisible(plan: ['step']), isTrue);
    expect(ChatTimeline.workVisible(files: true, overlay: true), isFalse);
    expect(
      ChatTimeline.workVisible(tasks: ['test'], modelPicker: true),
      isFalse,
    );
    expect(ChatTimeline.workVisible(tests: true), isTrue);
  });
}
