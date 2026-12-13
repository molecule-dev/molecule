import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/ai.dart';
import 'package:molecule_providers/src/chat.dart';
import 'package:molecule_providers/src/chat_history.dart';
import 'package:molecule_providers/src/chat_session.dart';
import 'package:molecule_providers/src/chat_session_store.dart';

final class _FakeChatProvider implements ChatProvider {
  Future<void> Function(
    ChatTurn turn,
    AiListener emit, {
    bool resume,
    String? lastEventId,
  })?
  onSend;
  Future<void> Function(ChatTurn turn, AiListener emit)? onSide;
  Future<void> Function(ChatTurn turn, AiListener emit)? onQueue;
  Future<List<ChatMessage>> Function()? onLoadHistory;
  final List<String> editedIds = [];
  final List<String> deletedIds = [];
  int abortCalls = 0;
  int abortOnServerCalls = 0;
  int clearCalls = 0;
  @override
  bool serverStreaming = false;
  @override
  AiJson metadata = const {};
  @override
  String? lastEventId;

  @override
  Future<void> send(
    ChatTurn turn,
    AiListener emit, {
    bool resume = false,
    String? lastEventId,
  }) async {
    if (onSend != null) {
      await onSend!(turn, emit, resume: resume, lastEventId: lastEventId);
    }
  }

  @override
  Future<void> sendSideMessage(ChatTurn turn, AiListener emit) async {
    if (onSide != null) await onSide!(turn, emit);
  }

  @override
  Future<void> queue(ChatTurn turn, AiListener emit) async {
    if (onQueue != null) {
      await onQueue!(turn, emit);
      return;
    }
    emit((
      type: 'message',
      payload: {
        'type': 'message',
        'message': {
          'id': turn.id,
          'role': 'user',
          'content': turn.message,
          'timestamp': 1,
          'queued': true,
        },
      },
    ));
  }

  @override
  Future<void> editQueued(
    String id,
    String message, {
    List<AiJson>? attachments,
  }) async {
    editedIds.add('$id:$message');
  }

  @override
  Future<void> deleteQueued(String id) async {
    deletedIds.add(id);
  }

  @override
  void abort() => abortCalls++;

  @override
  Future<void> abortOnServer({
    String? conversationId,
    bool userInitiated = false,
  }) async {
    abortOnServerCalls++;
  }

  @override
  Future<List<ChatMessage>> loadHistory() async =>
      onLoadHistory != null ? await onLoadHistory!() : const [];

  @override
  Future<void> clearHistory() async => clearCalls++;
}

void main() {
  setUp(resetChatStoresForTests);
  tearDown(resetChatStoresForTests);

  test('ChatSession streams deltas, tool calls, file diffs, cards, mode flips, and resolves ask_user in place across shared project stores', () async {
    final provider = _FakeChatProvider();
    final files = <(String, String)>[];
    final modes = <ChatMode>[];
    String? convId;

    provider.onSend = (turn, emit, {resume = false, lastEventId}) async {
      emit((type: 'conversation', payload: {'id': 'conv-1'}));
      emit((type: 'mode', payload: {'mode': 'plan'}));
      emit((type: 'message_start', payload: {'id': 'a1', 'timestamp': 100}));
      emit((type: 'thinking', payload: {'content': 'plan '}));
      emit((type: 'thinking', payload: {'content': 'step'}));
      emit((type: 'text', payload: {'content': 'Hello '}));
      emit((type: 'text', payload: {'content': 'world'}));
      emit((
        type: 'tool_use_start',
        payload: {'id': 't1', 'name': 'write_file'},
      ));
      emit((
        type: 'tool_input_delta',
        payload: {
          'id': 't1',
          'chars': 12,
          'partialInput': {'path': '/workspace/lib/a.dart'},
        },
      ));
      emit((
        type: 'tool_use',
        payload: {
          'id': 't1',
          'name': 'write_file',
          'input': {'path': '/workspace/lib/a.dart'},
        },
      ));
      emit((
        type: 'file_diff',
        payload: {
          'path': '/workspace/lib/a.dart',
          'oldContent': 'old',
          'newContent': 'new',
        },
      ));
      emit((
        type: 'tool_result',
        payload: {
          'id': 't1',
          'output': {'ok': true},
        },
      ));
      emit((
        type: 'tool_use',
        payload: {
          'id': 'ask1',
          'name': 'ask_user',
          'input': {'question': 'Proceed?'},
        },
      ));
      emit((
        type: 'card',
        payload: {
          'id': 'card-1',
          'timestamp': 150,
          'card': {'kind': 'model', 'label': 'Unit'},
        },
      ));
      emit((type: 'done', payload: {}));
    };

    final persistence = MemoryChatPersistence();
    final session = createChatSession(
      ChatSessionOptions(
        provider: provider,
        endpoint: '/chat?conversationId=conv-1',
        projectId: 'proj-1',
        loadOnMount: false,
        persistence: persistence,
        flushThrottle: Duration.zero,
        onFileChange: (p, c) => files.add((p, c)),
        onModeChange: modes.add,
        onConversationId: (id) => convId = id,
      ),
    );
    final disconnect = session.connect();
    addTearDown(disconnect);

    var notifications = 0;
    final unsub = session.subscribe(() => notifications++);
    addTearDown(unsub);

    await session.sendMessage('Build app');
    expect(notifications, greaterThan(0));
    expect(convId, 'conv-1');
    expect(modes, [ChatMode.plan]);
    expect(files, [('/workspace/lib/a.dart', 'new')]);

    final state = session.getState();
    expect(state.isLoading, isFalse);
    expect(state.mode, ChatMode.plan);
    expect(state.messages.map((m) => m.role), ['user', 'assistant', 'system']);
    final assistant = state.messages[1];
    expect(assistant.content, 'Hello world');
    expect(assistant.streaming, isFalse);
    expect(assistant.toolCalls.first['status'], 'done');
    expect(assistant.toolCalls.first['fileDiff'], {
      'original': 'old',
      'modified': 'new',
    });

    // Second session sharing the same project sees the transcript, and askUserAnswer resolves in place.
    final session2 = createChatSession(
      ChatSessionOptions(
        provider: provider,
        endpoint: '/chat?conversationId=conv-1',
        projectId: 'proj-1',
        loadOnMount: false,
      ),
    );
    final d2 = session2.connect();
    addTearDown(d2);
    expect(session2.getState().messages, hasLength(3));

    provider.onSend = (turn, emit, {resume = false, lastEventId}) async {
      emit((type: 'done', payload: {}));
    };
    await session2.sendMessage(
      'Yes, proceed',
      options: const ChatSendOptions(
        suppressUserMessage: true,
        askUserAnswer: true,
      ),
    );
    final updatedAsk = session2.getState().messages[1].toolCalls.firstWhere(
      (tc) => tc['id'] == 'ask1',
    );
    expect(updatedAsk['output'], 'Yes, proceed');
    expect(updatedAsk['status'], 'done');
    // Suppressed user message did not append a new bubble.
    expect(session2.getState().messages, hasLength(3));
  });

  test('ChatSession retries 5XX and transport drops with cancelable countdown, surfaces 4XX and limit errorMeta, and respects user abort and conversation switches', () async {
    final provider = _FakeChatProvider();
    var attempts = 0;
    provider.onSend = (turn, emit, {resume = false, lastEventId}) async {
      attempts++;
      if (attempts == 1) {
        emit((
          type: 'error',
          payload: {'status': 503, 'message': 'Server restarting'},
        ));
        return;
      }
      emit((type: 'message_start', payload: {'id': 'a2', 'timestamp': 200}));
      emit((type: 'text', payload: {'content': 'Recovered'}));
      emit((type: 'done', payload: {}));
    };

    final session = createChatSession(
      ChatSessionOptions(
        provider: provider,
        endpoint: '/chat?conversationId=c1',
        projectId: 'proj-retry',
        loadOnMount: false,
        retryTickDuration: const Duration(milliseconds: 5),
        flushThrottle: Duration.zero,
      ),
    );
    final disconnect = session.connect();
    addTearDown(disconnect);

    await session.sendMessage('Hello');
    // 503 before any server event schedules a resend countdown (attempt 1, 5s).
    expect(session.getState().retryCountdown?.attempt, 1);
    expect(session.getState().error, isNull);

    // Wait for countdown ticks to fire the resend cleanly.
    await Future<void>.delayed(const Duration(milliseconds: 80));
    expect(attempts, 2);
    expect(session.getState().retryCountdown, isNull);
    expect(session.getState().messages.last.content, 'Recovered');

    // Limit/billing error never auto-retries and populates errorMeta.
    provider.onSend = (turn, emit, {resume = false, lastEventId}) async {
      emit((
        type: 'error',
        payload: {
          'status': 500,
          'message': 'Out of credits',
          'limitType': 'credits',
          'billingAction': 'add_funds',
          'upgradeTier': 'pro',
        },
      ));
    };
    await session.sendMessage('More');
    expect(session.getState().retryCountdown, isNull);
    expect(session.getState().error, 'Out of credits');
    expect(session.getState().errorMeta?.billingAction, 'add_funds');
    expect(session.getState().errorMeta?.upgradeTier, 'pro');

    // cancelRetry surfaces original error and clears countdown.
    provider.onSend = (turn, emit, {resume = false, lastEventId}) async {
      emit((type: 'error', payload: {'transport': true, 'message': 'Dropped'}));
    };
    await session.sendMessage('Drop me');
    expect(session.getState().retryCountdown, isNotNull);
    session.cancelRetry();
    expect(session.getState().retryCountdown, isNull);
    expect(session.getState().error, 'Dropped');

    // User abort suppresses autonomous automatic sends until user re-engages.
    final blocked = Completer<void>();
    var sendCount = 0;
    provider.onSend = (turn, emit, {resume = false, lastEventId}) async {
      sendCount++;
      emit((type: 'message_start', payload: {'id': 'live', 'timestamp': 300}));
      emit((type: 'text', payload: {'content': 'Partial'}));
      await blocked.future;
    };
    final liveFuture = session.sendMessage('Long run');
    await Future<void>.delayed(const Duration(milliseconds: 10));
    session.abort();
    blocked.complete();
    await liveFuture;
    expect(provider.abortCalls, 1);
    expect(provider.abortOnServerCalls, 1);
    expect(session.getState().messages.last.metadata['aborted'], isTrue);

    final beforeAuto = sendCount;
    await session.sendMessage(
      'Fix these issues: lib/x.dart',
      options: const ChatSendOptions(automatic: true),
    );
    expect(sendCount, beforeAuto);

    // Genuine conversation switch bumps generation and clears transcript synchronously.
    session.update(
      ChatSessionOptions(
        provider: provider,
        endpoint: '/chat?conversationId=c2',
        projectId: 'proj-retry',
        loadOnMount: false,
      ),
    );
    expect(session.getState().messages, isEmpty);
  });

  test('ChatSession queues messages behind active turns, supports durable edit/delete/clearQueuedForFile, side-channel sends, and remote broadcast events', () async {
    final provider = _FakeChatProvider();
    final blocker = Completer<void>();
    provider.onSend = (turn, emit, {resume = false, lastEventId}) async {
      emit((type: 'message_start', payload: {'id': 'm1', 'timestamp': 1}));
      emit((type: 'text', payload: {'content': 'Working'}));
      await blocker.future;
      emit((type: 'done', payload: {}));
    };
    provider.onSide = (turn, emit) async {
      emit((
        type: 'message',
        payload: {
          'message': {
            'id': 'side-1',
            'role': 'user',
            'content': turn.message,
            'timestamp': 50,
          },
        },
      ));
    };

    final persistence = MemoryChatPersistence();
    final session = createChatSession(
      ChatSessionOptions(
        provider: provider,
        endpoint: '/chat?conversationId=q1',
        projectId: 'proj-q',
        loadOnMount: false,
        persistence: persistence,
        flushThrottle: Duration.zero,
      ),
    );
    final disconnect = session.connect();
    addTearDown(disconnect);

    final firstTurn = session.sendMessage('First');
    await Future<void>.delayed(const Duration(milliseconds: 10));

    // Queue two messages while streaming (one auto-fix for a.dart).
    await session.sendMessage('Queued note');
    await session.sendMessage('Fix these issues: lib/a.dart');

    final queuedMsgs = [
      for (final m in session.getState().messages)
        if (m.queued) m,
    ];
    expect(queuedMsgs, hasLength(2));

    // Edit first queued message.
    await session.editQueuedMessage(queuedMsgs[0].id, 'Edited note');
    expect(provider.editedIds, ['${queuedMsgs[0].id}:Edited note']);
    expect(
      session
          .getState()
          .messages
          .firstWhere((m) => m.id == queuedMsgs[0].id)
          .content,
      'Edited note',
    );

    // clearQueuedForFile removes only the auto-fix referencing lib/a.dart.
    session.clearQueuedForFile('/workspace/lib/a.dart');
    await Future<void>.delayed(const Duration(milliseconds: 10));
    expect(provider.deletedIds, [queuedMsgs[1].id]);

    // Side-channel message posts immediately without touching active stream.
    await session.sendMessage(
      '/teamsay hi team',
      options: const ChatSendOptions(sideChannel: true),
    );
    expect(session.getState().messages.any((m) => m.id == 'side-1'), isTrue);

    // Delete remaining queued item and complete turn.
    await session.deleteQueuedMessage(queuedMsgs[0].id);
    blocker.complete();
    await firstTurn;

    // Remote event ingestion builds live remote transcript and finalizes on done.
    session.applyRemoteEvent((
      type: 'message_start',
      payload: {'id': 'rem-1', 'timestamp': 500},
    ));
    session.applyRemoteEvent((
      type: 'text',
      payload: {'content': 'Remote reply'},
    ));
    expect(session.getState().isRemoteStreaming, isTrue);
    session.applyRemoteEvent((type: 'done', payload: {}));
    expect(session.getState().isRemoteStreaming, isFalse);
    expect(
      session.getState().messages.firstWhere((m) => m.id == 'rem-1').content,
      'Remote reply',
    );
  });
}
