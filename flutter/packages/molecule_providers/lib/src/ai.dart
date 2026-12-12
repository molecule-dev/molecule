import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

typedef AiJson = Map<String, dynamic>;
typedef AiEvent = ({String type, AiJson payload});
typedef AiListener = void Function(AiEvent);

class AiEndpoint {
  const AiEndpoint(this.path, {this.headers = const {}, this.model});
  final String path;
  final Map<String, String> headers;
  final String? model;
  RequestConfig request(
    HttpMethod method, {
    Object? data,
    Cancellation? cancellation,
    String suffix = '',
  }) => RequestConfig(
    method,
    '$path$suffix',
    headers: headers,
    data: data,
    cancellation: cancellation,
  );
}

class _StreamRequest {
  _StreamRequest(this.client);
  final HttpProvider client;
  Cancellation? active;
  void abort() {
    active?.abort();
    active = null;
  }

  Future<void> post(
    AiEndpoint config,
    AiJson body,
    AiListener emit, {
    bool batch = false,
  }) async {
    abort();
    final signal = active = Cancellation();
    try {
      final response = await client.stream(
        config.request(HttpMethod.post, data: body, cancellation: signal),
      );
      if (signal.isCancelled) return;
      final text = response.data.transform(utf8.decoder);
      if (batch &&
          !(response.headers['content-type'] ?? '').contains(
            'text/event-stream',
          )) {
        final json = jsonDecode(await text.join()) as AiJson;
        if (!signal.isCancelled) emit((type: 'batch', payload: json));
        return;
      }
      await for (final line in text.transform(const LineSplitter())) {
        if (signal.isCancelled) return;
        if (!line.startsWith('data: ')) continue;
        Object? event;
        try {
          event = jsonDecode(line.substring(6).trim());
        } on FormatException {
          continue;
        }
        if (event is AiJson && event['type'] is String)
          emit((type: event['type'] as String, payload: event));
      }
    } catch (e) {
      if (!signal.isCancelled)
        emit((
          type: 'error',
          payload: {
            'message': e is HttpError
                ? e.message ?? 'HTTP ${e.status}'
                : getErrorMessage(e),
          },
        ));
    } finally {
      if (identical(active, signal)) active = null;
    }
  }
}

class CopilotContext {
  const CopilotContext(
    this.prefix,
    this.suffix, {
    this.language,
    this.filePath,
    this.cursorLine,
    this.cursorColumn,
  });
  final String prefix, suffix;
  final String? language, filePath;
  final int? cursorLine, cursorColumn;
}

class CopilotSuggestion {
  const CopilotSuggestion(
    this.id,
    this.text, {
    this.label,
    this.metadata,
    this.range,
  });
  final String id, text;
  final String? label;
  final AiJson? metadata;
  final ({int startLine, int endLine, int startColumn, int endColumn})? range;
  factory CopilotSuggestion.fromJson(AiJson data) {
    final r = data['range'];
    return CopilotSuggestion(
      data['id'],
      data['text'],
      label: data['label'],
      metadata: data['metadata'],
      range: r == null
          ? null
          : (
              startLine: r['startLine'] as int,
              endLine: r['endLine'] as int,
              startColumn: r['startColumn'] as int,
              endColumn: r['endColumn'] as int,
            ),
    );
  }
}

abstract interface class CopilotProvider {
  String get name;
  Future<void> getSuggestions(
    CopilotContext context,
    AiEndpoint endpoint,
    AiListener listener, {
    int? maxSuggestions,
    String? projectId,
  });
  Future<void> acceptSuggestion(
    CopilotSuggestion suggestion,
    AiEndpoint endpoint,
  );
  Future<void> rejectSuggestion(
    CopilotSuggestion suggestion,
    AiEndpoint endpoint,
  );
  void abort();
}

const copilotBond = Bond<CopilotProvider>('ai-copilot');

class HttpCopilot implements CopilotProvider {
  HttpCopilot(HttpProvider client) : _request = _StreamRequest(client);
  final _StreamRequest _request;
  @override
  String get name => 'default';
  @override
  void abort() => _request.abort();
  @override
  Future<void> getSuggestions(
    CopilotContext context,
    AiEndpoint endpoint,
    AiListener listener, {
    int? maxSuggestions,
    String? projectId,
  }) => _request.post(endpoint, {
    'prefix': context.prefix,
    'suffix': context.suffix,
    'language': ?context.language,
    'filePath': ?context.filePath,
    'cursorLine': ?context.cursorLine,
    'cursorColumn': ?context.cursorColumn,
    'model': ?endpoint.model,
    'maxSuggestions': ?maxSuggestions,
    'projectId': ?projectId,
  }, listener);
  Future<void> _feedback(
    CopilotSuggestion suggestion,
    AiEndpoint endpoint,
    bool accepted,
  ) async {
    try {
      await _request.client.request(
        endpoint.request(
          HttpMethod.post,
          suffix: '/feedback',
          data: {
            'suggestionId': suggestion.id,
            'action': accepted ? 'accept' : 'reject',
            if (accepted) 'text': suggestion.text,
            'metadata': ?suggestion.metadata,
          },
        ),
      );
    } catch (_) {
      // Feedback is best effort. It cannot change the editor's decision.
    }
  }

  @override
  Future<void> acceptSuggestion(
    CopilotSuggestion suggestion,
    AiEndpoint endpoint,
  ) => _feedback(suggestion, endpoint, true);
  @override
  Future<void> rejectSuggestion(
    CopilotSuggestion suggestion,
    AiEndpoint endpoint,
  ) => _feedback(suggestion, endpoint, false);
}

class ImageGenerationRequest {
  const ImageGenerationRequest(
    this.prompt, {
    this.negativePrompt,
    this.size,
    this.count,
    this.format,
    this.quality,
    this.model,
    this.style,
  });
  final String prompt;
  final String? negativePrompt, size, format, quality, model, style;
  final int? count;
  AiJson body(AiEndpoint config) => {
    'prompt': prompt,
    'negativePrompt': ?negativePrompt,
    'size': ?size,
    'count': ?count,
    'format': ?format,
    'quality': ?quality,
    'model': ?(model ?? config.model),
    'style': ?style,
  };
}

class GeneratedImage {
  GeneratedImage.fromJson(AiJson raw, int index, {String? size})
    : id = raw['id'] ?? 'img-$index',
      url = raw['url'] ?? '',
      prompt = raw['prompt'] ?? '',
      revisedPrompt = raw['revisedPrompt'],
      width =
          raw['width'] ?? int.tryParse(size?.split('x').first ?? '') ?? 1024,
      height =
          raw['height'] ?? int.tryParse(size?.split('x').last ?? '') ?? 1024,
      createdAt = switch (raw['createdAt']) {
        num n => n.toInt(),
        String s =>
          DateTime.tryParse(s)?.millisecondsSinceEpoch ??
              DateTime.now().millisecondsSinceEpoch,
        _ => DateTime.now().millisecondsSinceEpoch,
      };
  final String id, url, prompt;
  final String? revisedPrompt;
  final int width, height, createdAt;
}

abstract interface class ImageGeneratorProvider {
  String get name;
  Future<List<GeneratedImage>> generate(
    ImageGenerationRequest request,
    AiEndpoint endpoint,
    AiListener listener,
  );
  Future<List<GeneratedImage>> loadHistory(AiEndpoint endpoint);
  Future<void> deleteImage(String id, AiEndpoint endpoint);
  void abort();
}

const imageGeneratorBond = Bond<ImageGeneratorProvider>('ai-image-generator');

class HttpImageGenerator implements ImageGeneratorProvider {
  HttpImageGenerator(HttpProvider client) : _request = _StreamRequest(client);
  final _StreamRequest _request;
  @override
  String get name => 'default';
  @override
  void abort() => _request.abort();
  @override
  Future<List<GeneratedImage>> generate(
    ImageGenerationRequest request,
    AiEndpoint endpoint,
    AiListener listener,
  ) async {
    final images = <GeneratedImage>[];
    await _request.post(endpoint, request.body(endpoint), (event) {
      if (event.type == 'batch') {
        listener((type: 'started', payload: {}));
        for (final raw in event.payload['images'] ?? []) {
          final image = GeneratedImage.fromJson(
            raw,
            images.length,
            size: request.size,
          );
          images.add(image);
          listener((type: 'image', payload: {'image': image}));
        }
        listener((
          type: 'done',
          payload: {'images': List.unmodifiable(images)},
        ));
      } else if (event.type == 'image') {
        final image = GeneratedImage.fromJson(
          event.payload['image'],
          images.length,
        );
        images.add(image);
        listener((type: 'image', payload: {'image': image}));
      } else {
        listener(event);
      }
    }, batch: true);
    return images;
  }

  @override
  Future<List<GeneratedImage>> loadHistory(AiEndpoint endpoint) async {
    try {
      final json =
          (await _request.client.json(endpoint.request(HttpMethod.get))).data
              as AiJson;
      final rows = json['images'] as List;
      return [
        for (final (i, row) in rows.indexed) GeneratedImage.fromJson(row, i),
      ];
    } catch (_) {
      return [];
    }
  }

  @override
  Future<void> deleteImage(String id, AiEndpoint endpoint) async {
    if (id.isEmpty || id == '.' || id == '..') throw ArgumentError.value(id);
    await _request.client.request(
      endpoint.request(
        HttpMethod.delete,
        suffix: '/${Uri.encodeComponent(id)}',
      ),
    );
  }
}

enum AssistantPosition { right, left, bottom, floating }

class AssistantConfig extends AiEndpoint {
  const AssistantConfig(
    super.path, {
    super.headers,
    this.position,
    this.systemContext,
    this.suggestions,
    this.maxMessages,
    this.persistSession = false,
    this.sessionKey,
  });
  final AssistantPosition? position;
  final String? systemContext, sessionKey;
  final List<AiJson>? suggestions;
  final int? maxMessages;
  final bool persistSession;
}

class AssistantMessage {
  const AssistantMessage(
    this.id,
    this.role,
    this.content,
    this.timestamp, {
    this.streaming = false,
    this.aborted = false,
  });
  final String id, role, content;
  final int timestamp;
  final bool streaming, aborted;
  AssistantMessage update({
    String text = '',
    bool end = false,
    bool abort = false,
  }) => AssistantMessage(
    id,
    role,
    content + text,
    timestamp,
    streaming: !end && !abort,
    aborted: abort,
  );
}

abstract interface class AssistantProvider implements Listenable {
  String get name;
  bool get isOpen;
  bool get isLoading;
  AssistantPosition get position;
  List<AssistantMessage> get messages;
  List<AiJson> get context;
  List<AiJson> get suggestions;
  String? get error;
  void open(AssistantConfig config);
  void close();
  void toggle(AssistantConfig config);
  void setContext(List<AiJson> data);
  void clearContext();
  Future<void> sendMessage(
    String message,
    AssistantConfig config,
    AiListener listener,
  );
  void abort();
  Future<void> clearHistory(AssistantConfig config);
  Future<List<AssistantMessage>> loadHistory(AssistantConfig config);
}

const assistantBond = Bond<AssistantProvider>('ai-assistant');

class HttpAssistant extends ChangeNotifier implements AssistantProvider {
  HttpAssistant(HttpProvider client) : _request = _StreamRequest(client);
  final _StreamRequest _request;
  int _counter = 0, _epoch = 0;
  bool _open = false, _loading = false;
  String? _error;
  AssistantPosition _position = AssistantPosition.right;
  List<AssistantMessage> _messages = const [];
  List<AiJson> _context = const [], _suggestions = const [];
  @override
  String get name => 'default';
  @override
  bool get isOpen => _open;
  @override
  bool get isLoading => _loading;
  @override
  String? get error => _error;
  @override
  AssistantPosition get position => _position;
  @override
  List<AssistantMessage> get messages => _messages;
  @override
  List<AiJson> get context => _context;
  @override
  List<AiJson> get suggestions => _suggestions;
  @override
  void open(AssistantConfig config) {
    _open = true;
    _position = config.position ?? position;
    if (config.suggestions != null)
      _suggestions = List.unmodifiable(config.suggestions!);
    notifyListeners();
  }

  @override
  void close() {
    _open = false;
    notifyListeners();
  }

  @override
  void toggle(AssistantConfig config) => isOpen ? close() : open(config);
  @override
  void setContext(List<AiJson> data) {
    _context = List.unmodifiable(data);
    notifyListeners();
  }

  @override
  void clearContext() => setContext([]);
  void _replace(
    String id, {
    String text = '',
    bool end = false,
    bool abort = false,
  }) {
    _messages = List.unmodifiable([
      for (final m in messages)
        m.id == id ? m.update(text: text, end: end, abort: abort) : m,
    ]);
    if (end || abort) _loading = false;
    notifyListeners();
  }

  @override
  void abort() {
    _epoch++;
    _request.abort();
    if (isLoading && messages.isNotEmpty)
      _replace(messages.last.id, abort: true);
  }

  @override
  Future<void> sendMessage(
    String message,
    AssistantConfig config,
    AiListener listener,
  ) async {
    abort();
    final epoch = _epoch;
    final now = DateTime.now().millisecondsSinceEpoch;
    final user = AssistantMessage('msg-${_counter++}', 'user', message, now);
    final reply = AssistantMessage(
      'msg-${_counter++}',
      'assistant',
      '',
      now,
      streaming: true,
    );
    final next = [...messages, user, reply];
    final limit = config.maxMessages;
    _messages = List.unmodifiable(
      limit != null && limit > 0 && limit < next.length
          ? next.sublist(next.length - limit)
          : next,
    );
    _loading = true;
    _error = null;
    notifyListeners();
    if (epoch != _epoch) return;
    await _request.post(
      config,
      {
        'message': message,
        'systemContext': ?config.systemContext,
        if (context.isNotEmpty) 'context': context,
      },
      (event) {
        if (epoch != _epoch) return;
        switch (event.type) {
          case 'text':
            _replace(reply.id, text: event.payload['content'] as String);
          case 'suggestion':
            _suggestions = List.unmodifiable(
              (event.payload['suggestions'] as List).cast<AiJson>(),
            );
            notifyListeners();
          case 'error':
            _error = event.payload['message'];
            _replace(reply.id, end: true);
          case 'done':
            _replace(reply.id, end: true);
        }
        listener(event);
      },
    );
    if (epoch == _epoch && isLoading) _replace(reply.id, end: true);
  }

  @override
  Future<void> clearHistory(AssistantConfig config) async {
    abort();
    _messages = const [];
    _error = null;
    _suggestions = List.unmodifiable(config.suggestions ?? []);
    notifyListeners();
    try {
      await _request.client.request(config.request(HttpMethod.delete));
    } catch (_) {
      // The user's local history stays cleared when offline.
    }
  }

  @override
  Future<List<AssistantMessage>> loadHistory(AssistantConfig config) async {
    abort();
    final epoch = _epoch;
    try {
      final json =
          (await _request.client.json(config.request(HttpMethod.get))).data
              as AiJson;
      final rows = json['messages'] as List;
      final loaded = [
        for (final (i, row) in rows.indexed)
          AssistantMessage(
            row['id'] ?? 'msg-$i',
            row['role'] ?? 'user',
            row['content'] ?? '',
            row['timestamp'] ?? DateTime.now().millisecondsSinceEpoch,
          ),
      ];
      if (epoch != _epoch) return [];
      _counter = loaded.length;
      _messages = List.unmodifiable(loaded);
      notifyListeners();
      return messages;
    } catch (_) {
      return [];
    }
  }

  @override
  void dispose() {
    _epoch++;
    _request.abort();
    super.dispose();
  }
}
