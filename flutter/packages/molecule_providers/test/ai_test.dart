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
    'complete',
    headers: {'x-project': 'local'},
    model: 'example',
  );
  test('copilot streams fragmented suggestions, skips malformed lines and sends distinct feedback', () async {
    bond(copilotBond, HttpCopilot(client));
    final api = getProvider(copilotBond);
    responses.addAll([
      reply(
        'data: broken\n: comment\ndata: {"type":"suggestion","suggestion":{"id":"a","text":"🙂","metadata":{"mode":"dart"},"range":{"startLine":1,"startColumn":2,"endLine":3,"endColumn":4}}}\r\ndata: {"type":"suggestions","suggestions":[]}\ndata: {"type":"done"}',
      ),
      reply({}),
      reply({}, status: 400),
    ]);
    await api.getSuggestions(
      const CopilotContext(
        'before',
        'after',
        filePath: 'a.dart',
        cursorColumn: 4,
        cursorLine: 1,
        language: 'dart',
      ),
      endpoint,
      events.add,
      projectId: 'local',
      maxSuggestions: 3,
    );
    expect(events.map((e) => e.type), ['suggestion', 'suggestions', 'done']);
    expect(requests.single.body, {
      'prefix': 'before',
      'suffix': 'after',
      'filePath': 'a.dart',
      'language': 'dart',
      'cursorColumn': 4,
      'cursorLine': 1,
      'model': 'example',
      'projectId': 'local',
      'maxSuggestions': 3,
    });
    expect(requests.single.headers['x-project'], 'local');
    final s = CopilotSuggestion.fromJson(events.first.payload['suggestion']);
    expect(s.range!.endColumn, 4);
    await api.acceptSuggestion(s, endpoint);
    await api.rejectSuggestion(s, endpoint);
    expect(requests[1].url.path, '/api/complete/feedback');
    expect(requests[1].body, {
      'action': 'accept',
      'suggestionId': 'a',
      'text': '🙂',
      'metadata': {'mode': 'dart'},
    });
    expect(requests[2].body, {
      'action': 'reject',
      'suggestionId': 'a',
      'metadata': {'mode': 'dart'},
    });
  });
  test('copilot aborts superseded requests and surfaces HTTP errors without stale events', () async {
    final api = HttpCopilot(client);
    final pending = Completer<http.StreamedResponse>();
    responses.addAll([
      pending.future,
      reply({'error': 'denied'}, status: 403),
    ]);
    const context = CopilotContext('a', 'b');
    final first = api.getSuggestions(context, endpoint, events.add);
    await Future<void>.delayed(Duration.zero);
    expect(requests.length, 1);
    await api.getSuggestions(context, endpoint, events.add);
    pending.complete(reply('data: {"type":"done"}'));
    await first;
    expect(events.single.type, 'error');
    expect(events.single.payload['message'], 'denied');
  });
  test('image generator normalizes batch dimensions, history and encoded deletion paths', () async {
    bond(imageGeneratorBond, HttpImageGenerator(client));
    final api = getProvider(imageGeneratorBond);
    const batch = {
      'images': [
        {'url': '/sample', 'createdAt': '2025-01-01T00:00:00Z'},
        {'id': 'custom', 'width': 42, 'height': 33},
      ],
    };
    responses.addAll([reply(batch), reply(batch), reply({})]);
    final images = await api.generate(
      const ImageGenerationRequest(
        'landscape',
        negativePrompt: 'rain',
        size: '1024x1792',
        count: 2,
        format: 'png',
        quality: 'hd',
        style: 'watercolor',
      ),
      endpoint,
      events.add,
    );
    expect(requests.single.body, {
      'prompt': 'landscape',
      'negativePrompt': 'rain',
      'size': '1024x1792',
      'count': 2,
      'format': 'png',
      'quality': 'hd',
      'style': 'watercolor',
      'model': 'example',
    });
    expect(events.map((e) => e.type), ['started', 'image', 'image', 'done']);
    expect(images.first.id, 'img-0');
    expect(images.first.height, 1792);
    expect(images.first.createdAt, DateTime.utc(2025).millisecondsSinceEpoch);
    expect(images.last.width, 42);
    expect((await api.loadHistory(endpoint)).first.height, 1024);
    await api.deleteImage('group/id', endpoint);
    expect(requests.last.url.path, '/api/complete/group%2Fid');
    expect(requests.last.method, 'DELETE');
  });
  test('image generator collects SSE images and handles errors, abort and missing history', () async {
    final api = HttpImageGenerator(client);
    responses.addAll([
      reply(
        'data: {"type":"progress","percent":24}\ndata: {"type":"image","image":{"id":"abc"}}\ndata: {"type":"done","images":[]}',
      ),
      reply({'error': 'denied'}, status: 403),
      reply({}, status: 404),
    ]);
    const request = ImageGenerationRequest('scene', model: 'override');
    final images = await api.generate(request, endpoint, events.add);
    expect(images.single.id, 'abc');
    expect(events.first.payload['percent'], 24);
    expect((requests.first.body as Map)['model'], 'override');
    expect(await api.generate(request, endpoint, events.add), isEmpty);
    expect(events.last.type, 'error');
    expect(await api.loadHistory(endpoint), isEmpty);
    final cancelled = api.generate(request, endpoint, events.add);
    api.abort();
    expect(await cancelled, isEmpty);
    expect(events.length, 4);
  });
  test('assistant sends context, separates thinking, updates suggestions and resets server history', () async {
    final service = HttpAssistant(client);
    addTearDown(service.dispose);
    bond(assistantBond, service);
    final api = getProvider(assistantBond);
    const config = AssistantConfig(
      'assistant',
      position: AssistantPosition.bottom,
      systemContext: 'help',
      suggestions: [
        {'label': 'first'},
      ],
      maxMessages: 2,
    );
    responses.addAll([
      reply({
        'messages': [
          {'role': 'user', 'content': 'earlier'},
        ],
      }),
      reply(
        'data: {"type":"thinking","content":"pending"}\ndata: {"type":"text","content":"Hi "}\ndata: {"type":"suggestion","suggestions":[{"label":"next"}]}\ndata: {"type":"text","content":"there"}\ndata: {"type":"done"}',
      ),
      reply({}),
    ]);
    int updates = 0;
    api.addListener(() => updates++);
    api.toggle(config);
    expect(api.isOpen, isTrue);
    expect(api.position, AssistantPosition.bottom);
    expect((await api.loadHistory(config)).single.content, 'earlier');
    api.setContext([
      {'type': 'file', 'label': 'document', 'value': 'hello'},
    ]);
    await api.sendMessage('test', config, events.add);
    expect(requests[1].body, {
      'message': 'test',
      'systemContext': 'help',
      'context': api.context,
    });
    expect(events.first.type, 'thinking');
    expect(api.messages.map((e) => e.content), ['test', 'Hi there']);
    expect(api.messages.last.streaming, isFalse);
    expect(api.suggestions.single['label'], 'next');
    api.clearContext();
    await api.clearHistory(config);
    expect(requests.last.method, 'DELETE');
    expect(api.messages, isEmpty);
    expect(api.suggestions.single['label'], 'first');
    expect(api.context, isEmpty);
    api.toggle(config);
    expect(api.isOpen, isFalse);
    expect(updates, greaterThan(8));
  });
  test('assistant finalizes truncated replies, tracks failures and aborts in-flight messages', () async {
    final api = HttpAssistant(client);
    addTearDown(api.dispose);
    const config = AssistantConfig('assistant');
    final pending = Completer<http.StreamedResponse>();
    responses.addAll([
      reply('data: {"type":"text","content":"short"}'),
      reply('data: {"type":"error","message":"failed"}'),
      pending.future,
    ]);
    await api.sendMessage('first', config, events.add);
    expect(api.messages.last.content, 'short');
    expect(api.isLoading, isFalse);
    await api.sendMessage('second', config, events.add);
    expect(api.error, 'failed');
    final run = api.sendMessage('third', config, events.add);
    await Future<void>.delayed(Duration.zero);
    expect(api.isLoading, isTrue);
    api.abort();
    pending.complete(reply('data: {"type":"text","content":"late"}'));
    await run;
    expect(api.messages.last.aborted, isTrue);
    expect(api.messages.last.content, isEmpty);
    expect(api.isLoading, isFalse);
  });
}
