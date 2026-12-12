import 'dart:async';
import 'dart:convert';

import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

import 'ai.dart';
import 'chat_history.dart';

class ChatTurn {
  const ChatTurn(
    this.message, {
    this.id,
    this.attachments = const [],
    this.suppressUserMessage = false,
    this.automatic = false,
    this.userInitiated = false,
    this.viaDictation = false,
  });
  final String message;
  final String? id;
  final List<AiJson> attachments;
  final bool suppressUserMessage, automatic, userInitiated, viaDictation;
  AiJson payload({bool queued = false}) => {
    'message': message,
    if (id != null) (queued ? 'id' : 'messageId'): id,
    if (attachments.isNotEmpty) 'attachments': attachments,
    if (suppressUserMessage) 'suppressUserMessage': true,
    if (automatic) 'automatic': true,
    if (userInitiated) 'userInitiated': true,
    if (viaDictation) 'viaDictation': true,
  };
}

abstract interface class ChatProvider {
  Future<void> send(
    ChatTurn turn,
    AiListener emit, {
    bool resume,
    String? lastEventId,
  });
  Future<void> sendSideMessage(ChatTurn turn, AiListener emit);
  Future<void> queue(ChatTurn turn, AiListener emit);
  Future<void> editQueued(
    String id,
    String message, {
    List<AiJson>? attachments,
  });
  Future<void> deleteQueued(String id);
  void abort();
  Future<void> abortOnServer({String? conversationId, bool userInitiated});
  Future<List<ChatMessage>> loadHistory();
  Future<void> clearHistory();
  bool get serverStreaming;
  AiJson get metadata;
  String? get lastEventId;
}

const chatBond = Bond<ChatProvider>('ai-chat');

class HttpChat implements ChatProvider {
  HttpChat(this.client, this.endpoint);
  final HttpProvider client;
  final AiEndpoint endpoint;
  Cancellation? _active;
  String? _cursor;
  String? get lastEventId => _cursor;
  bool _streaming = false;
  bool get serverStreaming => _streaming;
  AiJson _metadata = const {};
  AiJson get metadata => _metadata;
  void abort() {
    _active?.abort();
    _active = null;
  }

  String _path(String suffix) {
    final path = endpoint.path;
    final index = path.indexOf('?');
    return index < 0
        ? '$path$suffix'
        : '${path.substring(0, index)}$suffix${path.substring(index)}';
  }

  Future<void> send(
    ChatTurn turn,
    AiListener emit, {
    bool resume = false,
    String? lastEventId,
  }) async {
    abort();
    if (!resume) _cursor = null;
    final signal = _active = Cancellation();
    try {
      await _pump(
        {
          ...turn.payload(),
          'model': ?endpoint.model,
          if (resume) 'resume': true,
        },
        emit,
        signal,
        resume: resume,
        cursor: lastEventId ?? _cursor,
      );
    } finally {
      if (_active == signal) _active = null;
    }
  }

  Future<void> sendSideMessage(ChatTurn turn, AiListener emit) => _pump(
    {
      'message': turn.message,
      if (turn.suppressUserMessage) 'suppressUserMessage': true,
    },
    emit,
    Cancellation(),
    side: true,
  );
  Future<void> _pump(
    AiJson data,
    AiListener emit,
    Cancellation signal, {
    bool resume = false,
    String? cursor,
    bool side = false,
  }) async {
    final request = RequestConfig(
      HttpMethod.post,
      endpoint.path,
      data: data,
      headers: {
        if (resume) 'Accept': 'text/event-stream',
        if (resume && cursor != null) 'Last-Event-ID': cursor,
        ...endpoint.headers,
      },
      cancellation: signal,
      retry: RetryPolicy.never,
    );
    try {
      var retries = 0;
      while (!signal.isCancelled) {
        late final HttpResponse<Stream<List<int>>> response;
        try {
          response = await client.stream(request);
        } on HttpError catch (error) {
          if (!resume ||
              retries >= 2 ||
              !const {502, 503, 504}.contains(error.status))
            rethrow;
          await Future.any([
            signal.cancelled,
            Future<void>.delayed(Duration(milliseconds: 500 << retries++)),
          ]);
          continue;
        }
        await for (final line
            in response.data
                .transform(utf8.decoder)
                .transform(const LineSplitter())) {
          if (signal.isCancelled) return;
          if (!side && line.startsWith('id:'))
            _cursor = line.substring(3).trim();
          if (!line.startsWith('data:')) continue;
          Object? json;
          try {
            json = jsonDecode(line.substring(5).trim());
          } on FormatException {
            continue;
          }
          if (json is AiJson && json['type'] is String)
            emit((type: json['type'] as String, payload: json));
        }
        return;
      }
    } on HttpError catch (error) {
      if (signal.isCancelled) return;
      emit((
        type: 'error',
        payload: {
          'type': 'error',
          'status': error.status,
          'transport': error.status == 0,
          'message':
              error.message ??
              t(
                'chat.error.sendFailed',
                defaultValue: 'Failed to send message',
              ),
        },
      ));
    }
  }

  Future<AiJson> _queue(HttpMethod method, AiJson body) async {
    final response = await client.json(
      RequestConfig(
        method,
        _path('-queue'),
        headers: endpoint.headers,
        timeout: const Duration(seconds: 20),
        data: body,
      ),
    );
    return response.data as AiJson;
  }

  Future<void> queue(ChatTurn turn, AiListener emit) async {
    if (turn.id == null || turn.id!.isEmpty)
      throw ArgumentError('Queued turns require a stable message id');
    final result = await _queue(HttpMethod.post, turn.payload(queued: true));
    if (result['sendImmediately'] == true) {
      String? failure;
      await sendSideMessage(turn, (event) {
        if (event.type == 'error')
          failure = event.payload['message'] ?? 'Send failed';
        emit(event);
      });
      if (failure != null) throw StateError(failure!);
      emit((
        type: 'message',
        payload: {
          'type': 'message',
          'message': {
            'id': turn.id,
            'role': 'user',
            'content': turn.message,
            'timestamp': DateTime.now().millisecondsSinceEpoch,
            'queued': false,
            'hidden': true,
          },
        },
      ));
      return;
    }
    final message = result['message'];
    if (message is! AiJson ||
        message['id'] != turn.id ||
        message['queued'] is! bool)
      throw const FormatException('Invalid queue acknowledgement');
    emit((type: 'message', payload: {'type': 'message', 'message': message}));
  }

  Future<void> editQueued(
    String id,
    String message, {
    List<AiJson>? attachments,
  }) async {
    await _queue(HttpMethod.patch, {
      'id': id,
      'message': message,
      'attachments': ?attachments,
    });
  }

  Future<void> deleteQueued(String id) async {
    await _queue(HttpMethod.delete, {'id': id});
  }

  Future<void> abortOnServer({
    String? conversationId,
    bool userInitiated = false,
  }) async {
    await client.request(
      RequestConfig(
        HttpMethod.post,
        _path('-abort'),
        headers: endpoint.headers,
        keepalive: true,
        data: {
          'conversationId': ?conversationId,
          if (userInitiated) 'userInitiated': true,
        },
      ),
    );
  }

  Future<List<ChatMessage>> loadHistory() async {
    final json =
        (await client.json(endpoint.request(HttpMethod.get))).data as AiJson;
    final rows = (json['messages'] as List? ?? const []).cast<AiJson>();
    final messages = [
      for (final (i, row) in rows.indexed)
        ChatMessage.fromJson(row, fallbackId: 'msg-$i'),
    ];
    _streaming = json['streaming'] == true;
    _metadata = Map.unmodifiable(
      {...json}
        ..remove('messages')
        ..remove('streaming'),
    );
    return messages;
  }

  Future<void> clearHistory() async {
    abort();
    await client.request(endpoint.request(HttpMethod.delete));
    _cursor = null;
    _metadata = const {};
    _streaming = false;
  }
}
