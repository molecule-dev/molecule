import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

import 'ai.dart';
import 'chat_history.dart';

/// Generates an RFC 4122 version 4 UUID string.
String generateChatUuid([math.Random? random]) {
  final rng = random ?? math.Random.secure();
  final bytes = List<int>.generate(16, (_) => rng.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  String hex(int start, int end) => [
    for (var i = start; i < end; i++)
      bytes[i].toRadixString(16).padLeft(2, '0'),
  ].join();
  return '${hex(0, 4)}-${hex(4, 6)}-${hex(6, 8)}-${hex(8, 10)}-${hex(10, 16)}';
}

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
  AiJson payload({bool queued = false, String? overrideId}) {
    final effectiveId = overrideId ?? id;
    return {
      'message': message,
      if (effectiveId != null) (queued ? 'id' : 'messageId'): effectiveId,
      if (attachments.isNotEmpty) 'attachments': attachments,
      if (suppressUserMessage) 'suppressUserMessage': true,
      if (automatic) 'automatic': true,
      if (userInitiated) 'userInitiated': true,
      if (viaDictation) 'viaDictation': true,
    };
  }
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
  HttpChat(
    this.client,
    this.endpoint, {
    Future<void> Function(Duration)? delay,
    double Function()? random,
  }) : _delay = delay ?? Future<void>.delayed,
       _random = random ?? math.Random().nextDouble;

  static const int conflictMaxRetries = 10;
  static const int conflictBaseDelayMs = 500;
  static const int resumeMaxRetries = 2;
  static const int resumeBaseDelayMs = 300;
  static const int resumeMaxDelayMs = 5000;
  static const Set<int> resumeRetryStatuses = {502, 503, 504};

  final HttpProvider client;
  final AiEndpoint endpoint;
  final Future<void> Function(Duration) _delay;
  final double Function() _random;

  Cancellation? _active;
  String? _cursor;
  @override
  String? get lastEventId => _cursor;
  bool _streaming = false;
  @override
  bool get serverStreaming => _streaming;
  AiJson _metadata = const {};
  @override
  AiJson get metadata => _metadata;

  @override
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

  /// Parses an integer `Retry-After` (whole seconds) or returns null.
  static Duration? parseRetryAfterSeconds(String? header) {
    if (header == null) return null;
    final trimmed = header.trim();
    if (!RegExp(r'^\d+$').hasMatch(trimmed)) return null;
    final seconds = int.tryParse(trimmed);
    return seconds == null ? null : Duration(seconds: seconds);
  }

  Duration _resumeDelay(int attempt, String? retryAfterHeader) {
    final fromHeader = parseRetryAfterSeconds(retryAfterHeader);
    final base = resumeBaseDelayMs * (1 << attempt);
    final computedMs = fromHeader != null
        ? fromHeader.inMilliseconds
        : (base + (_random() * base)).round();
    return Duration(milliseconds: math.min(computedMs, resumeMaxDelayMs));
  }

  Future<void> _cancellableWait(Duration duration, Cancellation signal) async {
    if (signal.isCancelled) return;
    await Future.any<void>([signal.cancelled, _delay(duration)]);
  }

  static Map<String, Object?>? _decodeErrorMap(Object? data) {
    if (data is Map) {
      return {for (final e in data.entries) e.key.toString(): e.value};
    }
    if (data is String) {
      try {
        final decoded = jsonDecode(data);
        if (decoded is Map) {
          return {for (final e in decoded.entries) e.key.toString(): e.value};
        }
      } on FormatException {
        return null;
      }
    }
    return null;
  }

  @override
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

  @override
  Future<void> sendSideMessage(ChatTurn turn, AiListener emit) => _pump(
    {
      'message': turn.message,
      if (turn.suppressUserMessage) 'suppressUserMessage': true,
    },
    emit,
    Cancellation(),
    side: true,
  );

  Future<HttpResponse<Stream<List<int>>>> _streamResumeAware(
    RequestConfig request,
    Cancellation signal, {
    required bool resume,
  }) async {
    for (var attempt = 0; ; attempt++) {
      try {
        return await client.stream(request);
      } on HttpError catch (error) {
        if (!resume ||
            signal.isCancelled ||
            attempt >= resumeMaxRetries ||
            !resumeRetryStatuses.contains(error.status)) {
          rethrow;
        }
        final bodyMap = _decodeErrorMap(error.data);
        final retryAfterRaw =
            bodyMap?['retryAfter']?.toString() ??
            bodyMap?['retry-after']?.toString();
        await _cancellableWait(_resumeDelay(attempt, retryAfterRaw), signal);
        if (signal.isCancelled) rethrow;
      }
    }
  }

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
      HttpResponse<Stream<List<int>>>? response;
      for (var attempt = 0; attempt <= conflictMaxRetries; attempt++) {
        if (signal.isCancelled) return;
        try {
          response = await _streamResumeAware(request, signal, resume: resume);
          break;
        } on HttpError catch (error) {
          if (side || error.status != 409) rethrow;
          final body = _decodeErrorMap(error.data);
          final errorKey = body?['errorKey'];
          final hasErrorKey = errorKey is String && errorKey.isNotEmpty;
          if (hasErrorKey || attempt >= conflictMaxRetries) rethrow;
          final waitMs = conflictBaseDelayMs * (1 << attempt);
          await _cancellableWait(Duration(milliseconds: waitMs), signal);
          if (signal.isCancelled) return;
        }
      }
      if (response == null || signal.isCancelled) return;

      await for (final line
          in response.data
              .transform(utf8.decoder)
              .transform(const LineSplitter())) {
        if (signal.isCancelled) return;
        if (!side && line.startsWith('id:')) {
          _cursor = line.substring(3).trim();
        }
        if (!line.startsWith('data:')) continue;
        Object? json;
        try {
          json = jsonDecode(line.substring(5).trim());
        } on FormatException {
          continue;
        }
        if (json is AiJson && json['type'] is String) {
          emit((type: json['type'] as String, payload: json));
        }
      }
    } on HttpError catch (error) {
      if (signal.isCancelled) return;
      final body = _decodeErrorMap(error.data);
      final limitType = body?['limitType'] is String
          ? body!['limitType'] as String
          : null;
      final requiresSignup = body?['requiresSignup'] is bool
          ? body!['requiresSignup'] as bool
          : null;
      final billingAction = body?['billingAction'] is String
          ? body!['billingAction'] as String
          : null;
      final hasUpgradeTier =
          body != null &&
          body.containsKey('upgradeTier') &&
          (body['upgradeTier'] is String || body['upgradeTier'] == null);
      final upgradeTier = hasUpgradeTier
          ? body['upgradeTier'] as String?
          : null;
      final bodyError = body?['error'] is String
          ? body!['error'] as String
          : null;

      emit((
        type: 'error',
        payload: {
          'type': 'error',
          'status': error.status,
          'transport': error.status == 0,
          'message':
              bodyError ??
              error.message ??
              t(
                'chat.error.sendFailed',
                defaultValue: 'Failed to send message',
              ),
          if (limitType != null) 'limitType': limitType,
          if (requiresSignup != null) 'requiresSignup': requiresSignup,
          if (billingAction != null) 'billingAction': billingAction,
          if (hasUpgradeTier) 'upgradeTier': upgradeTier,
        },
      ));
    } catch (error) {
      if (signal.isCancelled) return;
      emit((
        type: 'error',
        payload: {
          'type': 'error',
          'transport': true,
          'message': error.toString(),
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

  @override
  Future<void> queue(ChatTurn turn, AiListener emit) async {
    final id = (turn.id == null || turn.id!.isEmpty)
        ? generateChatUuid()
        : turn.id!;
    final result = await _queue(
      HttpMethod.post,
      turn.payload(queued: true, overrideId: id),
    );
    if (result['sendImmediately'] == true) {
      String? failure;
      await sendSideMessage(turn, (event) {
        if (event.type == 'error') {
          failure = event.payload['message'] as String? ?? 'Send failed';
        }
        emit(event);
      });
      if (failure != null) throw StateError(failure!);
      emit((
        type: 'message',
        payload: {
          'type': 'message',
          'message': {
            'id': id,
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
        message['id'] != id ||
        message['queued'] is! bool) {
      throw const FormatException('Invalid queue acknowledgement');
    }
    emit((type: 'message', payload: {'type': 'message', 'message': message}));
  }

  @override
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

  @override
  Future<void> deleteQueued(String id) async {
    await _queue(HttpMethod.delete, {'id': id});
  }

  @override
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

  @override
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

  @override
  Future<void> clearHistory() async {
    abort();
    await client.request(endpoint.request(HttpMethod.delete));
    _cursor = null;
    _metadata = const {};
    _streaming = false;
  }
}
