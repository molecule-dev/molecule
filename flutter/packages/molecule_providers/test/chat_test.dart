import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  final requests =
      <({String method, Uri url, Object? body, Map<String, String> headers})>[];
  final responses = <FutureOr<http.StreamedResponse>>[];
  final events = <AiEvent>[];
  late HttpClient client;
  http.StreamedResponse reply(Object value, {int status = 200}) {
    final stream = value is String;
    final bytes = utf8.encode(stream ? value : jsonEncode(value));
    return http.StreamedResponse(
      Stream.fromIterable([
        for (final b in bytes) [b],
      ]),
      status,
      headers: {
        'content-type': stream ? 'text/event-stream' : 'application/json',
      },
    );
  }

  setUp(() {
    requests.clear();
    responses.clear();
    events.clear();
    client = HttpClient(
      baseUrl: Uri.parse('https://example.org/api/'),
      transport: MockClient.streaming((request, body) async {
        final raw = await body.bytesToString();
        requests.add((
          method: request.method,
          url: request.url,
          body: raw.isEmpty ? null : jsonDecode(raw),
          headers: request.headers,
        ));
        return await responses.removeAt(0);
      }),
    );
  });
  tearDown(() {
    client.close();
    reset();
  });
  const endpoint = AiEndpoint(
    'chat?project=a',
    headers: {'x-project': 'a'},
    model: 'unit',
  );
  test('Chat reconciles pending tool output, queued edits and optimistic echoes without regressing streamed content', () {
    ChatMessage msg(
      String id,
      String text, {
      String role = 'assistant',
      bool queued = false,
      bool streaming = false,
      List<AiJson> tools = const [],
    }) => ChatMessage(
      id,
      role,
      text,
      timestamp: 1,
      streaming: streaming,
      queued: queued,
      toolCalls: tools,
    );
    final local = msg(
      'a',
      'longer',
      streaming: true,
      tools: [
        {
          'output': {'status': 'awaiting_response'},
          'streamInputChars': 2,
        },
      ],
    );
    expect(local.progress, 58);
    final remote = msg(
      'a',
      'new',
      tools: [
        {'output': null},
      ],
    );
    expect(remote.progress, 103);
    final queued = msg('q', 'queued', queued: true, role: 'user');
    final other = msg('q2', 'user', queued: true, role: 'user');
    final result = convergeHistory(
      [
        local,
        queued,
        other,
        msg('temp', 'user', role: 'user'),
        msg('t', 'text'),
      ],
      [
        remote,
        msg('q', 'edit', role: 'user'),
        msg('new', 'user', role: 'user'),
        msg('t', 't'),
      ],
    );
    expect(result.map((m) => m.id), ['a', 'q', 'new', 't', 'q2']);
    expect(result.first.streaming, isTrue);
    expect(result.first.content, 'new');
    expect(result[1].content, 'edit');
    expect(result[3].content, 'text');
    expect(result.last, same(other));
    expect(
      convergeHistory([local], [msg('a', 'queued', queued: true)]).single,
      same(local),
    );
  });
  test('Chat history restores timestamps, tool status, legacy blocks, authors and conversation metadata', () async {
    final api = HttpChat(client, endpoint);
    responses.addAll([
      reply({
        'messages': [
          {
            'role': 'assistant',
            'timestamp': '2026-01-01T00:00:00Z',
            'content': 'hello',
            'author': {'id': 45},
            'toolCalls': [
              {
                'id': 'one',
                'output': {'error': 'busy'},
              },
              {
                'id': 'two',
                'output': {'ok': true},
              },
            ],
          },
        ],
        'streaming': true,
        'conversationId': 'thread',
      }),
      reply({}),
    ]);
    final msg = (await api.loadHistory()).single;
    expect(msg.id, 'msg-0');
    expect(msg.timestamp, DateTime.utc(2026).millisecondsSinceEpoch);
    expect(msg.toolCalls.map((c) => c['status']), ['error', 'done']);
    expect(msg.blocks.map((c) => c['type']), [
      'text',
      'tool_call',
      'tool_call',
    ]);
    expect(msg.toJson()['author'], {'id': 45});
    expect(api.metadata, {'conversationId': 'thread'});
    expect(api.serverStreaming, isTrue);
    await api.clearHistory();
    expect(api.metadata, isEmpty);
    expect(requests.map((r) => r.method), ['GET', 'DELETE']);
  });
  test('Chat resumes fragmented events using the last cursor and isolates side turns', () async {
    bond(chatBond, HttpChat(client, endpoint));
    final api = getProvider(chatBond);
    responses.addAll([
      reply('id: 42\r\ndata: garbage\ndata: {"type":"text","content":"💬"}\n'),
      reply('id: 999\ndata: {"type":"note"}\n'),
      reply('id: 43\ndata: {"type":"done"}'),
      reply({'error': 'denied'}, status: 403),
    ]);
    await api.send(
      const ChatTurn('first', id: 'u', viaDictation: true),
      events.add,
    );
    expect(requests.first.body, {
      'message': 'first',
      'messageId': 'u',
      'viaDictation': true,
      'model': 'unit',
    });
    expect(events.single.payload['content'], '💬');
    await api.sendSideMessage(const ChatTurn('side'), events.add);
    expect(api.lastEventId, '42');
    await api.send(const ChatTurn(''), events.add, resume: true);
    expect(requests.last.headers['last-event-id'], '42');
    expect(requests.last.headers['accept'], 'text/event-stream');
    expect(api.lastEventId, '43');
    await api.send(const ChatTurn('new'), events.add);
    expect(api.lastEventId, isNull);
    expect(events.map((e) => e.type), ['text', 'note', 'done', 'error']);
    expect(events.last.payload['status'], 403);
  });
  test('Chat queue preserves project queries, validates acknowledgement and handles server-side abort', () async {
    final api = HttpChat(client, endpoint);
    responses.addAll([
      reply({
        'message': {'id': 'u', 'queued': true},
      }),
      reply({}),
      reply({}),
      reply({}),
      reply({
        'message': {'id': 'wrong', 'queued': true},
      }),
      reply({'sendImmediately': true}),
      reply('data: {"type":"done"}\n'),
    ]);
    const turn = ChatTurn('text', id: 'u', userInitiated: true);
    await api.queue(turn, events.add);
    expect(events.single.payload['message']['queued'], isTrue);
    await api.editQueued('u', 'edited', attachments: []);
    await api.deleteQueued('u');
    await api.abortOnServer(conversationId: 'thread', userInitiated: true);
    expect(requests.map((r) => r.method), ['POST', 'PATCH', 'DELETE', 'POST']);
    expect(
      requests.first.url.toString(),
      'https://example.org/api/chat-queue?project=a',
    );
    expect(requests[1].body, {
      'id': 'u',
      'message': 'edited',
      'attachments': [],
    });
    expect(requests[2].body, {'id': 'u'});
    expect(requests.last.url.path, '/api/chat-abort');
    expect(requests.last.body, {
      'conversationId': 'thread',
      'userInitiated': true,
    });
    await expectLater(api.queue(turn, events.add), throwsFormatException);
    await api.queue(turn, events.add);
    expect(events.last.payload['message']['hidden'], isTrue);
    expect(events.last.payload['message']['queued'], isFalse);
  });

  test('HttpChat retries 409 lock conflicts, stops on errorKey 409, parses limit billing metadata, honors resume Retry-After jitter, and generates queue UUIDs', () async {
    final delays = <Duration>[];
    final api = HttpChat(
      client,
      endpoint,
      delay: (d) async => delays.add(d),
      random: () => 0.5,
    );
    responses.addAll([
      // Lock-held 409 retries twice then succeeds.
      reply({'error': 'busy'}, status: 409),
      reply({'error': 'busy'}, status: 409),
      reply('data: {"type":"done"}\n'),
      // 409 with errorKey fails immediately without retrying.
      reply({
        'error': 'Deleting project',
        'errorKey': 'project.deleting',
      }, status: 409),
      // 402 structured limit / billing metadata error.
      reply({
        'error': 'Insufficient credits',
        'limitType': 'monthly_credits',
        'requiresSignup': false,
        'billingAction': 'add_funds',
        'upgradeTier': null,
      }, status: 402),
      // Resume 503 with retryAfter then 502 with jitter then 200.
      reply({'error': 'draining', 'retryAfter': '2'}, status: 503),
      reply({'error': 'bad gateway'}, status: 502),
      reply('data: {"type":"done"}\n'),
    ]);

    await api.send(const ChatTurn('retry-lock'), events.add);
    expect(delays, [
      const Duration(milliseconds: 500),
      const Duration(milliseconds: 1000),
    ]);
    expect(events.last.type, 'done');

    delays.clear();
    await api.send(const ChatTurn('deleting'), events.add);
    expect(delays, isEmpty);
    expect(events.last.type, 'error');
    expect(events.last.payload['status'], 409);

    await api.send(const ChatTurn('billed'), events.add);
    expect(events.last.type, 'error');
    expect(events.last.payload['status'], 402);
    expect(events.last.payload['limitType'], 'monthly_credits');
    expect(events.last.payload['requiresSignup'], isFalse);
    expect(events.last.payload['billingAction'], 'add_funds');
    expect(events.last.payload.containsKey('upgradeTier'), isTrue);
    expect(events.last.payload['upgradeTier'], isNull);

    delays.clear();
    await api.send(const ChatTurn(''), events.add, resume: true);
    expect(delays, [
      const Duration(seconds: 2),
      // attempt=1: base=600, random=0.5 -> 600 + 300 = 900ms
      const Duration(milliseconds: 900),
    ]);
    expect(events.last.type, 'done');

    // queue() without id auto-generates a UUID v4 and echoes it back.
    final uuidPattern = RegExp(
      r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
    );
    String? capturedId;
    final autoClient = HttpClient(
      baseUrl: Uri.parse('https://example.org/api/'),
      transport: MockClient.streaming((request, body) async {
        final parsed = jsonDecode(await body.bytesToString()) as Map;
        capturedId = parsed['id'] as String?;
        return reply({
          'message': {
            'id': capturedId,
            'queued': true,
            'role': 'user',
            'content': 'hi',
          },
        });
      }),
    );
    addTearDown(autoClient.close);
    final autoChat = HttpChat(autoClient, endpoint);
    final qEvents = <AiEvent>[];
    await autoChat.queue(const ChatTurn('hi'), qEvents.add);
    expect(capturedId, matches(uuidPattern));
    expect(qEvents.single.payload['message']['id'], capturedId);
  });
}
