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
}
