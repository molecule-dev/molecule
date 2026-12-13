import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

import 'ai.dart';
import 'chat.dart';
import 'chat_history.dart';
import 'chat_session_store.dart';

const String _autofixPrefix = 'Fix these issues:';
const int _retryBaseSeconds = 5;
const int _retryMaxSeconds = 30;
const int _maxRetryAttempts = 8;

/// Options for [ChatSession.sendMessage].
final class ChatSendOptions {
  const ChatSendOptions({
    this.messageId,
    this.suppressUserMessage = false,
    this.automatic = false,
    this.askUserAnswer = false,
    this.userInitiated = false,
    this.sideChannel = false,
    this.viaDictation = false,
  });

  final String? messageId;
  final bool suppressUserMessage;
  final bool automatic;
  final bool askUserAnswer;
  final bool userInitiated;
  final bool sideChannel;
  final bool viaDictation;
}

/// Immutable snapshot of everything a chat view renders.
final class ChatSessionState {
  const ChatSessionState({
    this.messages = const [],
    this.isLoading = false,
    this.isRemoteStreaming = false,
    this.error,
    this.errorMeta,
    this.mode = ChatMode.execute,
    this.fastMode = false,
    this.streamingStatus,
    this.backgroundTasks = const [],
    this.retryCountdown,
  });

  final List<ChatMessage> messages;
  final bool isLoading;
  final bool isRemoteStreaming;
  final String? error;
  final ChatErrorMeta? errorMeta;
  final ChatMode mode;
  final bool fastMode;
  final String? streamingStatus;
  final List<BackgroundTaskState> backgroundTasks;
  final ChatRetryCountdown? retryCountdown;
}

/// Stable idle state for server/SSR rendering.
const ChatSessionState kChatServerState = ChatSessionState();

/// Configuration options for [createChatSession].
final class ChatSessionOptions {
  const ChatSessionOptions({
    required this.provider,
    required this.endpoint,
    this.projectId,
    this.agentName = defaultAgentName,
    this.loadOnMount = true,
    this.readOnly = false,
    this.onFileChange,
    this.onModeChange,
    this.onConversationId,
    this.onStreamEvent,
    this.persistence,
    this.retryTickDuration = const Duration(seconds: 1),
    this.flushThrottle = const Duration(milliseconds: 50),
    this.statusDwell = const Duration(milliseconds: 650),
    this.remotePollInterval = const Duration(seconds: 3),
    this.resumePollInterval = const Duration(seconds: 1),
    this.durableQueue = true,
  });

  final ChatProvider provider;
  final String endpoint;
  final String? projectId;
  final String agentName;
  final bool loadOnMount;
  final bool readOnly;
  final void Function(String path, String content)? onFileChange;
  final void Function(ChatMode mode)? onModeChange;
  final void Function(String id)? onConversationId;
  final void Function(AiEvent event)? onStreamEvent;
  final ChatSessionPersistence? persistence;
  final Duration retryTickDuration;
  final Duration flushThrottle;
  final Duration statusDwell;
  final Duration remotePollInterval;
  final Duration resumePollInterval;

  /// Whether [provider.queue] is used to durably enqueue messages while streaming.
  final bool durableQueue;
}

sealed class _RetryTarget {
  const _RetryTarget();
}

final class _ResumeTarget extends _RetryTarget {
  const _ResumeTarget(this.id, this.content);
  final String id;
  final String content;
}

final class _ResendTarget extends _RetryTarget {
  const _ResendTarget({
    required this.message,
    required this.attachments,
    required this.options,
    this.userMsgId,
  });

  final String message;
  final List<AiJson> attachments;
  final ChatSendOptions options;
  final String? userMsgId;
}

final class _MsgStreamCtx {
  _MsgStreamCtx({
    required this.id,
    required this.assistantText,
    required this.blocks,
    required this.toolCalls,
    required this.scheduleFlush,
    required this.flushNow,
  });

  final String id;
  String assistantText;
  List<AiJson> blocks;
  List<AiJson> toolCalls;
  int? loopLimitReached;
  final void Function(ChatMessage Function(ChatMessage m)) scheduleFlush;
  final void Function([ChatMessage Function(ChatMessage m)?]) flushNow;
}

/// Test-only helper: clears all project-keyed chat stores.
void resetChatStoresForTests() => clearChatMessageStores();

/// Framework-free chat session managing transcripts, streaming, queueing,
/// 5XX/transport backoff retries, conversation switching, and remote turns.
final class ChatSession {
  ChatSession(ChatSessionOptions init)
    : _provider = init.provider,
      _endpoint = init.endpoint,
      _projectId = init.projectId,
      _agentName = init.agentName,
      _loadOnMount = init.loadOnMount,
      _readOnly = init.readOnly,
      _onFileChange = init.onFileChange,
      _onModeChange = init.onModeChange,
      _onConversationId = init.onConversationId,
      _onStreamEvent = init.onStreamEvent,
      _persistence = init.persistence,
      _retryTickDuration = init.retryTickDuration,
      _flushThrottle = init.flushThrottle,
      _statusDwell = init.statusDwell,
      _remotePollInterval = init.remotePollInterval,
      _resumePollInterval = init.resumePollInterval,
      _durableQueue = init.durableQueue,
      _activeKey = init.projectId ?? 'default';

  ChatProvider _provider;
  String _endpoint;
  String? _projectId;
  String _agentName;
  final bool _loadOnMount;
  bool _readOnly;
  void Function(String path, String content)? _onFileChange;
  void Function(ChatMode mode)? _onModeChange;
  void Function(String id)? _onConversationId;
  void Function(AiEvent event)? _onStreamEvent;
  final ChatSessionPersistence? _persistence;
  final Duration _retryTickDuration;
  final Duration _flushThrottle;
  final Duration _statusDwell;
  final Duration _remotePollInterval;
  final Duration _resumePollInterval;
  final bool _durableQueue;

  String _activeKey;
  String? _subscribedKey;
  final Set<VoidCallback> _listeners = {};

  String? _error;
  ChatErrorMeta? _errorMeta;
  ChatRetryCountdown? _retryCountdown;
  ChatMode _mode = ChatMode.execute;
  bool _fastMode = false;
  String? _streamingStatus;

  ChatSessionState? _cachedState;
  int? _generation;
  int _idCounter = 0;
  bool _mounted = true;
  bool _connected = false;
  bool _sending = false;
  bool _userAborted = false;

  Timer? _flushTimer;
  VoidCallback? _pendingFlush;
  ({int generation, _MsgStreamCtx ctx})? _remoteCtx;

  final List<String?> _statusQueue = [];
  Timer? _statusTimer;

  int _retryAttempt = 0;
  Timer? _retryTimer;
  int _retrySeconds = 0;
  _RetryTarget? _retryTarget;
  String? _pendingRetryError;

  ChatSessionState getServerState() => kChatServerState;

  ChatSessionState getState() {
    final store = getChatMessageStore(_activeKey);
    final c = _cachedState;
    if (c != null &&
        identical(c.messages, store.messages) &&
        c.isLoading == store.streaming &&
        c.isRemoteStreaming == store.remoteStreaming &&
        identical(c.backgroundTasks, store.backgroundTasks) &&
        c.error == _error &&
        identical(c.errorMeta, _errorMeta) &&
        c.mode == _mode &&
        c.fastMode == _fastMode &&
        c.streamingStatus == _streamingStatus &&
        identical(c.retryCountdown, _retryCountdown)) {
      return c;
    }
    final next = ChatSessionState(
      messages: store.messages,
      isLoading: store.streaming,
      isRemoteStreaming: store.remoteStreaming,
      error: _error,
      errorMeta: _errorMeta,
      mode: _mode,
      fastMode: _fastMode,
      streamingStatus: _streamingStatus,
      backgroundTasks: store.backgroundTasks,
      retryCountdown: _retryCountdown,
    );
    _cachedState = next;
    return next;
  }

  void _notify() {
    for (final listener in List<VoidCallback>.of(_listeners)) {
      listener();
    }
  }

  void _onStoreChange() => _notify();

  void _syncStoreSubscription() {
    final want = _listeners.isNotEmpty ? _activeKey : null;
    if (want == _subscribedKey) return;
    if (_subscribedKey != null) {
      getChatMessageStore(_subscribedKey!).listeners.remove(_onStoreChange);
    }
    if (want != null) {
      getChatMessageStore(want).listeners.add(_onStoreChange);
    }
    _subscribedKey = want;
  }

  VoidCallback subscribe(VoidCallback listener) {
    _listeners.add(listener);
    _syncStoreSubscription();
    return () {
      _listeners.remove(listener);
      _syncStoreSubscription();
    };
  }

  void _setError(String? next) {
    if (next == _error) return;
    _error = next;
    _notify();
  }

  void _setErrorMeta(ChatErrorMeta? next) {
    if (identical(next, _errorMeta)) return;
    _errorMeta = next;
    _notify();
  }

  void _setRetryCountdown(ChatRetryCountdown? next) {
    _retryCountdown = next;
    _notify();
  }

  void _setModeInternal(ChatMode next) {
    if (next == _mode) return;
    _mode = next;
    _notify();
  }

  void setMode(ChatMode next) {
    _setModeInternal(next);
    _onModeChange?.call(next);
  }

  void setFastMode(bool next) {
    if (next == _fastMode) return;
    _fastMode = next;
    _notify();
  }

  void _setStreamingStatus(String? next) {
    if (next == _streamingStatus) return;
    _streamingStatus = next;
    _notify();
  }

  void _pumpStatus() {
    if (_statusQueue.isEmpty) {
      _statusTimer = null;
      return;
    }
    final next = _statusQueue.removeAt(0);
    _setStreamingStatus(next);
    _statusTimer = Timer(
      next == null ? Duration.zero : _statusDwell,
      _pumpStatus,
    );
  }

  void _enqueueStatus(String? label) {
    if (_statusQueue.isNotEmpty && _statusQueue.last == label) return;
    if (label != null && _statusQueue.isNotEmpty && _statusQueue.last == null) {
      _statusQueue.removeLast();
    }
    _statusQueue.add(label);
    _statusTimer ??= Timer(Duration.zero, _pumpStatus);
  }

  void _resetStatusQueue() {
    _statusTimer?.cancel();
    _statusTimer = null;
    _statusQueue.clear();
    _setStreamingStatus(null);
  }

  bool _isStale(String key) =>
      _generation != null && getChatMessageStore(key).generation != _generation;

  void _setMessages(
    String key,
    List<ChatMessage> Function(List<ChatMessage> prev) updater,
  ) {
    if (_isStale(key)) return;
    setChatStoreMessages(key, updater);
  }

  void _setIsLoading(String key, bool streaming) {
    if (_isStale(key)) return;
    setChatStoreStreaming(key, streaming);
  }

  void _applyServerMode() {
    final raw = _provider.metadata['mode'];
    final next = switch (raw) {
      'plan' => ChatMode.plan,
      'execute' => ChatMode.execute,
      _ => null,
    };
    if (next == null || next == _mode) return;
    _setModeInternal(next);
    _onModeChange?.call(next);
  }

  void _restoreBackgroundTasks(String key) {
    final raw = _provider.metadata['backgroundTasks'];
    if (raw is! List) return;
    final tasks = [
      for (final item in raw)
        if (item is Map)
          BackgroundTaskState.fromJson(
            item.map((k, v) => MapEntry(k.toString(), v)),
          ),
    ];
    if (tasks.isNotEmpty) mergeChatBackgroundTasks(key, tasks);
  }

  void _restoreUserStop(String key, int intentRevision) {
    final store = getChatMessageStore(key);
    final stoppedAt = _provider.metadata['userStoppedAt'];
    if (store.userIntentRevision == intentRevision &&
        !store.streaming &&
        stoppedAt is String &&
        stoppedAt.isNotEmpty) {
      store.stoppedByUser = true;
    }
  }

  ({
    void Function(ChatMessage Function(ChatMessage m)) scheduleFlush,
    void Function([ChatMessage Function(ChatMessage m)?]) flushNow,
  })
  _createFlushScheduler(String key, String targetId) {
    void scheduleFlush(ChatMessage Function(ChatMessage m) buildUpdate) {
      _pendingFlush = () {
        _setMessages(
          key,
          (prev) => [
            for (final m in prev) m.id == targetId ? buildUpdate(m) : m,
          ],
        );
      };
      _flushTimer ??= Timer(_flushThrottle, () {
        _flushTimer = null;
        final fn = _pendingFlush;
        _pendingFlush = null;
        fn?.call();
      });
    }

    void flushNow([ChatMessage Function(ChatMessage m)? buildUpdate]) {
      _flushTimer?.cancel();
      _flushTimer = null;
      if (buildUpdate != null) {
        _pendingFlush = () {
          _setMessages(
            key,
            (prev) => [
              for (final m in prev) m.id == targetId ? buildUpdate(m) : m,
            ],
          );
        };
      }
      final fn = _pendingFlush;
      _pendingFlush = null;
      fn?.call();
    }

    return (scheduleFlush: scheduleFlush, flushNow: flushNow);
  }

  static ChatMessage _updateMessage(
    ChatMessage message, {
    String? content,
    int? timestamp,
    bool? queued,
    bool? streaming,
    List<AiJson>? toolCalls,
    List<AiJson>? blocks,
    AiJson? extraMeta,
  }) {
    final mergedMeta = extraMeta == null
        ? message.metadata
        : Map<String, dynamic>.unmodifiable({
            ...message.metadata,
            ...extraMeta,
          });
    return ChatMessage(
      message.id,
      message.role,
      content ?? message.content,
      timestamp: timestamp ?? message.timestamp,
      queued: queued ?? message.queued,
      streaming: streaming ?? message.streaming,
      toolCalls: toolCalls ?? message.toolCalls,
      blocks: blocks ?? message.blocks,
      metadata: mergedMeta,
    );
  }

  static ChatMessage _applyCtxToMessage(
    ChatMessage m,
    _MsgStreamCtx ctx, {
    bool? streaming,
  }) => _updateMessage(
    m,
    content: ctx.assistantText,
    blocks: [for (final b in ctx.blocks) Map<String, dynamic>.of(b)],
    toolCalls: [for (final tc in ctx.toolCalls) Map<String, dynamic>.of(tc)],
    streaming: streaming,
    extraMeta: ctx.loopLimitReached != null
        ? {'loopLimitReached': ctx.loopLimitReached}
        : null,
  );

  // ── Backoff auto-retry ───────────────────────────────────────────────────

  void _clearRetryTimers() {
    _retryTimer?.cancel();
    _retryTimer = null;
  }

  void _resetRetry() {
    _clearRetryTimers();
    _retryAttempt = 0;
    _retryTarget = null;
    _pendingRetryError = null;
    _setRetryCountdown(null);
  }

  void _fireRetry(String key) {
    _clearRetryTimers();
    _setRetryCountdown(null);
    final target = _retryTarget;
    _retryTarget = null;
    if (target == null || !_mounted) return;
    switch (target) {
      case _ResumeTarget(:final id, :final content):
        unawaited(_resumeStream(key, id, content));
      case _ResendTarget(
        :final message,
        :final attachments,
        :final options,
        :final userMsgId,
      ):
        if (userMsgId != null) {
          _setMessages(
            key,
            (prev) => [
              for (final m in prev)
                if (m.id != userMsgId) m,
            ],
          );
        }
        unawaited(
          _sendMessageInternal(
            key,
            message,
            attachments: attachments,
            options: ChatSendOptions(
              messageId: userMsgId ?? options.messageId,
              suppressUserMessage: options.suppressUserMessage,
              automatic: options.automatic,
              askUserAnswer: options.askUserAnswer,
              userInitiated: options.userInitiated,
              sideChannel: options.sideChannel,
              viaDictation: options.viaDictation,
            ),
            autoRetry: true,
          ),
        );
    }
  }

  bool _scheduleRetry(String key, _RetryTarget target, String message) {
    if (_retryAttempt >= _maxRetryAttempts) return false;
    final attempt = ++_retryAttempt;
    _retryTarget = target;
    _pendingRetryError = message;
    final waitSeconds = math.min(
      _retryMaxSeconds,
      _retryBaseSeconds * (1 << (attempt - 1)),
    );
    _retrySeconds = waitSeconds;
    _setRetryCountdown(
      ChatRetryCountdown(secondsRemaining: waitSeconds, attempt: attempt),
    );
    _clearRetryTimers();
    _retryTimer = Timer.periodic(_retryTickDuration, (_) {
      _retrySeconds -= 1;
      if (_retrySeconds <= 0) {
        _fireRetry(key);
      } else {
        _setRetryCountdown(
          ChatRetryCountdown(secondsRemaining: _retrySeconds, attempt: attempt),
        );
      }
    });
    return true;
  }

  void _handleStreamError(String key, AiJson payload, _RetryTarget target) {
    final status = payload['status'];
    final isServerError = status is int && status >= 500 && status < 600;
    final isTransportDrop = payload['transport'] == true && !_userAborted;
    final limitType = payload['limitType'] as String?;
    final requiresSignup = payload['requiresSignup'] as bool?;
    final billingAction = payload['billingAction'] as String?;
    final upgradeTier = payload['upgradeTier'] as String?;
    final message =
        payload['message'] as String? ??
        t('chat.error.sendFailed', defaultValue: 'Failed to send message');

    final retryable =
        (isServerError || isTransportDrop) &&
        limitType == null &&
        requiresSignup != true;
    if (retryable && _scheduleRetry(key, target, message)) return;

    _retryAttempt = 0;
    _setError(message);
    _setErrorMeta(
      limitType != null
          ? ChatErrorMeta(
              limitType: limitType,
              requiresSignup: requiresSignup,
              billingAction: billingAction,
              upgradeTier: upgradeTier,
            )
          : null,
    );
  }

  /// Cancels any pending auto-retry countdown and surfaces the original error.
  void cancelRetry() {
    _clearRetryTimers();
    final message = _pendingRetryError;
    if (message != null) {
      _setError(message);
      _setErrorMeta(null);
    }
    _retryAttempt = 0;
    _retryTarget = null;
    _pendingRetryError = null;
    _setRetryCountdown(null);
  }

  // ── Transcript mutations ─────────────────────────────────────────────────

  void appendCardMessage(String id, int timestamp, AiJson card) {
    final key = _activeKey;
    _setMessages(key, (prev) {
      if (prev.any((m) => m.id == id)) return prev;
      return [
        ...prev,
        ChatMessage(
          id,
          'system',
          '',
          timestamp: timestamp,
          metadata: Map.unmodifiable({'cardEvent': card}),
        ),
      ];
    });
  }

  void appendCompleteMessage(ChatMessage message) =>
      _appendCompleteMessage(_activeKey, message);

  void _appendCompleteMessage(String key, ChatMessage message) {
    final store = getChatMessageStore(key);
    final existingIdx = store.messages.indexWhere((m) => m.id == message.id);
    final existing = existingIdx >= 0 ? store.messages[existingIdx] : null;
    if (message.queued &&
        (store.deliveredQueueIds.contains(message.id) ||
            (existing != null && !existing.queued))) {
      return;
    }
    if (!message.queued) {
      if (message.metadata['hidden'] == true ||
          store.pending.any((e) => e.userMsgId == message.id)) {
        store.deliveredQueueIds.add(message.id);
      }
      store.pending.removeWhere((e) => e.userMsgId == message.id);
    } else {
      final entryIdx = store.pending.indexWhere(
        (e) => e.userMsgId == message.id,
      );
      if (entryIdx >= 0) {
        store.pending[entryIdx]
          ..accepted = true
          ..message = message.content;
      } else if (_durableQueue) {
        store.pending.add(
          ChatQueueEntry(
            userMsgId: message.id,
            message: message.content,
            durable: true,
            accepted: true,
            suppressUserMessage: message.metadata['hidden'] == true,
            automatic: message.metadata['automatic'] == true,
            viaDictation: message.metadata['viaDictation'] == true,
          ),
        );
      }
    }
    persistChatQueue(_persistence, key, store.pending);
    if (message.metadata['hidden'] == true) {
      if (!message.queued) {
        _setMessages(
          key,
          (prev) => [
            for (final item in prev)
              if (item.id != message.id || !item.queued) item,
          ],
        );
      }
      return;
    }
    _setMessages(key, (prev) {
      final idx = prev.indexWhere((item) => item.id == message.id);
      if (idx < 0) return [...prev, message];
      if (!prev[idx].queued) return prev;
      return [
        for (var i = 0; i < prev.length; i++) i == idx ? message : prev[i],
      ];
    });
  }

  void _applyContentEvent(String key, _MsgStreamCtx ctx, AiEvent event) {
    final payload = event.payload;
    switch (event.type) {
      case 'text':
        final delta = payload['content'] as String? ?? '';
        ctx.assistantText += delta;
        if (ctx.blocks.isNotEmpty && ctx.blocks.last['type'] == 'text') {
          ctx.blocks.last['content'] =
              '${ctx.blocks.last['content'] as String? ?? ''}$delta';
        } else {
          ctx.blocks.add({'type': 'text', 'content': delta});
        }
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'thinking':
        final delta = payload['content'] as String? ?? '';
        if (ctx.blocks.isNotEmpty && ctx.blocks.last['type'] == 'thinking') {
          final last = ctx.blocks.last;
          last['content'] = '${last['content'] as String? ?? ''}$delta';
          final started =
              last['_startedAt'] as int? ??
              DateTime.now().millisecondsSinceEpoch;
          last['durationMs'] = DateTime.now().millisecondsSinceEpoch - started;
        } else {
          final now = DateTime.now().millisecondsSinceEpoch;
          ctx.blocks.add({
            'type': 'thinking',
            'content': delta,
            'durationMs': 0,
            '_startedAt': now,
          });
        }
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'tool_use':
        final id = payload['id'] as String? ?? '';
        final existingIdx = ctx.toolCalls.indexWhere((tc) => tc['id'] == id);
        if (existingIdx >= 0) {
          ctx.toolCalls[existingIdx]
            ..['name'] = payload['name']
            ..['input'] = payload['input']
            ..['status'] = 'running';
        } else {
          ctx.toolCalls.add({
            'id': id,
            'name': payload['name'],
            'input': payload['input'],
            'status': 'running',
          });
          ctx.blocks.add({'type': 'tool_call', 'id': id});
        }
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'tool_use_start':
        final id = payload['id'] as String? ?? '';
        if (!ctx.toolCalls.any((tc) => tc['id'] == id)) {
          ctx.toolCalls.add({
            'id': id,
            'name': payload['name'],
            'input': null,
            'status': 'running',
            'streamInputChars': 0,
          });
          ctx.blocks.add({'type': 'tool_call', 'id': id});
        }
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'tool_input_delta':
        final id = payload['id'] as String? ?? '';
        final idx = ctx.toolCalls.indexWhere((tc) => tc['id'] == id);
        if (idx >= 0) {
          final tc = ctx.toolCalls[idx];
          tc['streamInputChars'] =
              (tc['streamInputChars'] as int? ?? 0) +
              (payload['chars'] as num? ?? 0).toInt();
          final partial = payload['partialInput'];
          if (partial is Map) {
            final currentInput = tc['input'] is Map
                ? Map<String, dynamic>.from(tc['input'] as Map)
                : <String, dynamic>{};
            currentInput.addAll(
              partial.map((k, v) => MapEntry(k.toString(), v)),
            );
            tc['input'] = currentInput;
          }
        }
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'tool_result':
        final id = payload['id'] as String? ?? '';
        final idx = ctx.toolCalls.indexWhere((tc) => tc['id'] == id);
        if (idx >= 0) {
          final output = payload['output'];
          ctx.toolCalls[idx]
            ..['output'] = output
            ..['status'] = deriveChatToolStatus(output);
        }
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'file_diff':
        final path = payload['path'] as String? ?? '';
        final norm = path.replaceFirst(RegExp(r'^/workspace/'), '');
        for (var i = ctx.toolCalls.length - 1; i >= 0; i--) {
          final tc = ctx.toolCalls[i];
          final name = tc['name'];
          final input = tc['input'];
          final tcPath = input is Map ? (input['path'] as String? ?? '') : '';
          if ((name == 'write_file' || name == 'edit_file') &&
              tcPath.replaceFirst(RegExp(r'^/workspace/'), '') == norm) {
            tc['fileDiff'] = {
              'original': payload['oldContent'] as String? ?? '',
              'modified': payload['newContent'] as String? ?? '',
            };
            ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
            break;
          }
        }
        clearQueuedForFile(path);
        _onFileChange?.call(path, payload['newContent'] as String? ?? '');
      case 'commit_suggestion':
        ctx.scheduleFlush(
          (m) => _updateMessage(
            m,
            extraMeta: {
              'commitSuggestion': {
                'files': payload['files'],
                'status': 'pending',
              },
            },
          ),
        );
      case 'verification_result':
        ctx.blocks.add({
          'type': 'verification',
          'status': payload['status'],
          if (payload['output'] != null) 'output': payload['output'],
          if (payload['renderCheckUnavailable'] == true)
            'renderCheckUnavailable': true,
          if (payload['workspaces'] != null)
            'workspaces': payload['workspaces'],
          if (payload['categories'] != null)
            'categories': payload['categories'],
        });
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'resource_limit':
        ctx.blocks.add({
          'type': 'resource_limit',
          'resource': payload['resource'],
          'message': payload['message'],
        });
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'compaction':
        final count = payload['compactedCount'];
        final summary = payload['summary'] as String? ?? '';
        ctx.blocks.add({
          'type': 'text',
          'content':
              '**Context compacted** — $count older messages were summarized to free space.\n\n$summary',
        });
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
      case 'loop_limit_reached':
        ctx.loopLimitReached = (payload['maxLoops'] as num?)?.toInt();
        ctx.scheduleFlush((m) => _applyCtxToMessage(m, ctx));
    }
  }

  ({AiListener onEvent, VoidCallback finalizeCurrent}) _createMessageStream(
    String key, {
    required VoidCallback markTerminal,
    _ResendTarget? retrySend,
  }) {
    _MsgStreamCtx? currentCtx;
    var sawServerEvent = false;
    var attachedToLiveTurn = false;
    final streamGeneration = getChatMessageStore(key).generation;

    Future<void> convergeFromServer() async {
      try {
        final history = await _provider.loadHistory();
        if (!_mounted || history.isEmpty) return;
        if (getChatMessageStore(key).generation != streamGeneration) return;
        _setMessages(key, (prev) => convergeHistory(prev, history));
      } catch (_) {}
    }

    void reseedCurrentFromStore() {
      final ctx = currentCtx;
      if (ctx == null) return;
      final store = getChatMessageStore(key);
      final idx = store.messages.indexWhere((m) => m.id == ctx.id);
      if (idx < 0) return;
      final storeMsg = store.messages[idx];
      final ctxMsg = ChatMessage(
        ctx.id,
        'assistant',
        ctx.assistantText,
        timestamp: 0,
        blocks: ctx.blocks,
        toolCalls: ctx.toolCalls,
      );
      if (storeMsg.progress > ctxMsg.progress) {
        ctx.assistantText = storeMsg.content;
        ctx.blocks = [
          for (final b in storeMsg.blocks) Map<String, dynamic>.of(b),
        ];
        ctx.toolCalls = [
          for (final tc in storeMsg.toolCalls) Map<String, dynamic>.of(tc),
        ];
      }
    }

    void finalizeCurrent() {
      final ctx = currentCtx;
      if (ctx == null) return;
      currentCtx = null;
      if (ctx.assistantText.isEmpty &&
          ctx.blocks.isEmpty &&
          ctx.toolCalls.isEmpty &&
          ctx.loopLimitReached == null) {
        ctx.flushNow();
        _setMessages(
          key,
          (prev) => [
            for (final m in prev)
              if (m.id != ctx.id) m,
          ],
        );
        return;
      }
      ctx.flushNow((m) => _applyCtxToMessage(m, ctx, streaming: false));
    }

    void applyOrphanToolResult(String toolCallId, Object? output) {
      final msgs = getChatMessageStore(key).messages;
      ChatMessage? holder;
      for (var i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].toolCalls.any(
          (tc) => tc['id'] == toolCallId && !tc.containsKey('output'),
        )) {
          holder = msgs[i];
          break;
        }
      }
      if (holder == null) return;
      final holderId = holder.id;
      _setMessages(
        key,
        (prev) => [
          for (final m in prev)
            if (m.id == holderId)
              _updateMessage(
                m,
                toolCalls: [
                  for (final tc in m.toolCalls)
                    if (tc['id'] == toolCallId && !tc.containsKey('output'))
                      {
                        ...tc,
                        'output': output,
                        'status': deriveChatToolStatus(output),
                      }
                    else
                      tc,
                ],
              )
            else
              m,
        ],
      );
    }

    void startMessage(String id, int timestamp) {
      finalizeCurrent();
      final scheduler = _createFlushScheduler(key, id);
      currentCtx = _MsgStreamCtx(
        id: id,
        assistantText: '',
        blocks: [],
        toolCalls: [],
        scheduleFlush: scheduler.scheduleFlush,
        flushNow: scheduler.flushNow,
      );
      _setMessages(
        key,
        (prev) => [
          ...prev,
          ChatMessage(
            id,
            'assistant',
            '',
            timestamp: timestamp,
            streaming: true,
          ),
        ],
      );
    }

    void onEvent(AiEvent event) {
      if (getChatMessageStore(key).generation != streamGeneration) return;
      if (event.type != 'error') sawServerEvent = true;
      _onStreamEvent?.call(event);

      final payload = event.payload;
      switch (event.type) {
        case 'queue_removed':
          final mid = payload['messageId'] as String?;
          if (mid != null) removeChatQueuedMessage(_persistence, key, mid);
          return;
        case 'background_task':
          final rawTask = payload['task'];
          if (rawTask is Map) {
            mergeChatBackgroundTasks(key, [
              BackgroundTaskState.fromJson(
                rawTask.map((k, v) => MapEntry(k.toString(), v)),
              ),
            ]);
          }
          return;
        case 'context_usage':
          return;
        case 'message_start':
          _enqueueStatus(null);
          startMessage(
            payload['id'] as String? ?? 'assistant-${++_idCounter}',
            (payload['timestamp'] as num?)?.toInt() ??
                DateTime.now().millisecondsSinceEpoch,
          );
          return;
        case 'attached':
          attachedToLiveTurn = true;
          final mid = payload['messageId'] as String?;
          if (mid != null && currentCtx?.id != mid) {
            final store = getChatMessageStore(key);
            final idx = store.messages.indexWhere((m) => m.id == mid);
            if (idx >= 0) {
              final existing = store.messages[idx];
              finalizeCurrent();
              final scheduler = _createFlushScheduler(key, existing.id);
              currentCtx = _MsgStreamCtx(
                id: existing.id,
                assistantText: existing.content,
                blocks: [
                  for (final b in existing.blocks) Map<String, dynamic>.of(b),
                ],
                toolCalls: [
                  for (final tc in existing.toolCalls)
                    Map<String, dynamic>.of(tc),
                ],
                scheduleFlush: scheduler.scheduleFlush,
                flushNow: scheduler.flushNow,
              );
              _setMessages(
                key,
                (prev) => [
                  for (final m in prev)
                    m.id == existing.id ? m.withStreaming(true) : m,
                ],
              );
            } else {
              startMessage(
                mid,
                (payload['timestamp'] as num?)?.toInt() ??
                    DateTime.now().millisecondsSinceEpoch,
              );
            }
          }
          unawaited(convergeFromServer().then((_) => reseedCurrentFromStore()));
          return;
        case 'card':
          final card = payload['card'];
          if (card is Map) {
            appendCardMessage(
              payload['id'] as String? ?? 'card-${++_idCounter}',
              (payload['timestamp'] as num?)?.toInt() ??
                  DateTime.now().millisecondsSinceEpoch,
              card.map((k, v) => MapEntry(k.toString(), v)),
            );
          }
          return;
        case 'message':
          final msg = payload['message'];
          if (msg is Map) {
            _appendCompleteMessage(
              key,
              ChatMessage.fromJson(
                msg.map((k, v) => MapEntry(k.toString(), v)),
              ),
            );
          }
          return;
        case 'mode':
          final modeStr = payload['mode'] as String?;
          if (modeStr == 'plan') {
            setMode(ChatMode.plan);
          } else if (modeStr == 'execute') {
            setMode(ChatMode.execute);
          }
          return;
        case 'status':
          _enqueueStatus(payload['label'] as String?);
          return;
        case 'conversation':
          final cid = payload['id'] as String?;
          if (cid != null) _onConversationId?.call(cid);
          return;
        case 'done':
          markTerminal();
          _retryAttempt = 0;
          finalizeCurrent();
          if (attachedToLiveTurn) unawaited(convergeFromServer());
          return;
        case 'error':
          markTerminal();
          _handleStreamError(
            key,
            payload,
            !sawServerEvent && retrySend != null
                ? retrySend
                : _ResumeTarget(
                    currentCtx?.id ?? '',
                    currentCtx?.assistantText ?? '',
                  ),
          );
          finalizeCurrent();
          return;
      }

      final ctx = currentCtx;
      if (ctx == null) {
        if (event.type == 'tool_result') {
          final id = payload['id'] as String?;
          if (id != null) applyOrphanToolResult(id, payload['output']);
        }
        return;
      }
      _applyContentEvent(key, ctx, event);
    }

    return (onEvent: onEvent, finalizeCurrent: finalizeCurrent);
  }

  void _finalizeRemoteStream(String key) {
    final entry = _remoteCtx;
    _remoteCtx = null;
    if (entry == null) return;
    if (getChatMessageStore(key).generation != entry.generation) return;
    entry.ctx.flushNow(
      (m) => _applyCtxToMessage(m, entry.ctx, streaming: false),
    );
  }

  /// Signals that a pushed broadcast event arrived for this conversation.
  void noteRemoteStreamEvent() {
    final key = _activeKey;
    final generation = getChatMessageStore(key).generation;
    startChatRemoteStreamPoll(key, () async {
      final accepted = acceptedChatQueueIds(key);
      final intentRevision = getChatMessageStore(key).userIntentRevision;
      var history = await _provider.loadHistory();
      if (getChatMessageStore(key).generation == generation) {
        _restoreBackgroundTasks(key);
        _restoreUserStop(key, intentRevision);
        if (_durableQueue) {
          history = restoreChatQueuedMessages(
            _persistence,
            key,
            history,
            acceptedBeforeLoad: accepted,
          );
        }
      }
      return (streaming: _provider.serverStreaming, history: history);
    }, interval: _remotePollInterval);
  }

  /// Ingests one pushed broadcast frame from a turn running elsewhere.
  void applyRemoteEvent(AiEvent event) {
    final key = _activeKey;
    final store = getChatMessageStore(key);
    final payload = event.payload;
    if (event.type == 'queue_removed') {
      final mid = payload['messageId'] as String?;
      if (mid != null) removeChatQueuedMessage(_persistence, key, mid);
      return;
    }
    if (event.type == 'background_task') {
      final rawTask = payload['task'];
      if (rawTask is Map) {
        mergeChatBackgroundTasks(key, [
          BackgroundTaskState.fromJson(
            rawTask.map((k, v) => MapEntry(k.toString(), v)),
          ),
        ]);
      }
      return;
    }
    if (event.type == 'context_usage') return;
    if (event.type == 'card') {
      final card = payload['card'];
      if (card is Map) {
        appendCardMessage(
          payload['id'] as String? ?? 'card-${++_idCounter}',
          (payload['timestamp'] as num?)?.toInt() ??
              DateTime.now().millisecondsSinceEpoch,
          card.map((k, v) => MapEntry(k.toString(), v)),
        );
      }
      return;
    }
    if (event.type == 'message') {
      final rawMsg = payload['message'];
      if (rawMsg is Map) {
        final msg = ChatMessage.fromJson(
          rawMsg.map((k, v) => MapEntry(k.toString(), v)),
        );
        if (msg.role == 'user' &&
            store.streaming &&
            !_durableQueue &&
            !store.messages.any((m) => m.id == msg.id && m.queued)) {
          return;
        }
        _appendCompleteMessage(key, msg);
      }
      return;
    }
    if (store.streaming) return;

    if (_remoteCtx != null && _remoteCtx!.generation != store.generation) {
      _remoteCtx = null;
    }

    switch (event.type) {
      case 'mode':
        final modeStr = payload['mode'] as String?;
        if (modeStr == 'plan') setMode(ChatMode.plan);
        if (modeStr == 'execute') setMode(ChatMode.execute);
        return;
      case 'status':
        _enqueueStatus(payload['label'] as String?);
        return;
      case 'message_start':
        _finalizeRemoteStream(key);
        final id = payload['id'] as String? ?? 'assistant-${++_idCounter}';
        final ts =
            (payload['timestamp'] as num?)?.toInt() ??
            DateTime.now().millisecondsSinceEpoch;
        final existingIdx = store.messages.indexWhere((m) => m.id == id);
        final existing = existingIdx >= 0 ? store.messages[existingIdx] : null;
        final scheduler = _createFlushScheduler(key, id);
        final ctx = _MsgStreamCtx(
          id: id,
          assistantText: existing?.content ?? '',
          blocks: [
            for (final b in existing?.blocks ?? const <AiJson>[])
              Map<String, dynamic>.of(b),
          ],
          toolCalls: [
            for (final tc in existing?.toolCalls ?? const <AiJson>[])
              Map<String, dynamic>.of(tc),
          ],
          scheduleFlush: scheduler.scheduleFlush,
          flushNow: scheduler.flushNow,
        );
        _remoteCtx = (generation: store.generation, ctx: ctx);
        if (existing != null) {
          _setMessages(
            key,
            (prev) => [
              for (final m in prev) m.id == id ? m.withStreaming(true) : m,
            ],
          );
        } else {
          _setMessages(
            key,
            (prev) => [
              ...prev,
              ChatMessage(id, 'assistant', '', timestamp: ts, streaming: true),
            ],
          );
        }
        setChatStoreRemoteStreaming(key, true);
        return;
      case 'done':
      case 'error':
        _finalizeRemoteStream(key);
        _resetStatusQueue();
        setChatStoreRemoteStreaming(key, false);
        if (event.type == 'done' &&
            _mounted &&
            !_readOnly &&
            !store.stoppedByUser &&
            store.pending.isNotEmpty) {
          final next = store.pending.first;
          if (!next.durable) store.pending.removeAt(0);
          persistChatQueue(_persistence, key, store.pending);
          unawaited(
            _sendMessageInternal(
              key,
              next.message,
              attachments: next.attachments,
              options: ChatSendOptions(
                messageId: next.userMsgId,
                suppressUserMessage: next.suppressUserMessage,
                automatic: next.automatic,
                userInitiated: next.userInitiated,
                viaDictation: next.viaDictation,
              ),
            ),
          );
        }
        return;
    }

    var entry = _remoteCtx;
    if (entry == null) {
      if (store.messages.isEmpty || store.messages.last.role != 'assistant') {
        setChatStoreRemoteStreaming(key, true);
        return;
      }
      final lastMsg = store.messages.last;
      final scheduler = _createFlushScheduler(key, lastMsg.id);
      entry = (
        generation: store.generation,
        ctx: _MsgStreamCtx(
          id: lastMsg.id,
          assistantText: lastMsg.content,
          blocks: [for (final b in lastMsg.blocks) Map<String, dynamic>.of(b)],
          toolCalls: [
            for (final tc in lastMsg.toolCalls) Map<String, dynamic>.of(tc),
          ],
          scheduleFlush: scheduler.scheduleFlush,
          flushNow: scheduler.flushNow,
        ),
      );
      _remoteCtx = entry;
      _setMessages(
        key,
        (prev) => [
          for (final m in prev) m.id == lastMsg.id ? m.withStreaming(true) : m,
        ],
      );
    }
    setChatStoreRemoteStreaming(key, true);
    _applyContentEvent(key, entry.ctx, event);
  }

  /// Sends a message (or queues it behind an active turn).
  Future<void> sendMessage(
    String message, {
    List<AiJson> attachments = const [],
    ChatSendOptions options = const ChatSendOptions(),
  }) => _sendMessageInternal(
    _activeKey,
    message,
    attachments: attachments,
    options: options,
  );

  Future<void> _sendMessageInternal(
    String key,
    String message, {
    List<AiJson> attachments = const [],
    ChatSendOptions options = const ChatSendOptions(),
    bool autoRetry = false,
  }) async {
    if (!_mounted) return;

    if (options.sideChannel) {
      try {
        await _provider.sendSideMessage(
          ChatTurn(message, suppressUserMessage: options.suppressUserMessage),
          (event) {
            if (!_mounted || _isStale(key)) return;
            if (event.type == 'message' && event.payload['message'] is Map) {
              _appendCompleteMessage(
                key,
                ChatMessage.fromJson(
                  (event.payload['message'] as Map).map(
                    (k, v) => MapEntry(k.toString(), v),
                  ),
                ),
              );
            } else if (event.type == 'card' && event.payload['card'] is Map) {
              appendCardMessage(
                event.payload['id'] as String? ?? 'card-${++_idCounter}',
                (event.payload['timestamp'] as num?)?.toInt() ??
                    DateTime.now().millisecondsSinceEpoch,
                (event.payload['card'] as Map).map(
                  (k, v) => MapEntry(k.toString(), v),
                ),
              );
            } else if (event.type == 'error') {
              _setError(
                event.payload['message'] as String? ??
                    t(
                      'chat.error.sendFailed',
                      defaultValue: 'Failed to send message',
                    ),
              );
            }
          },
        );
      } catch (error) {
        if (_mounted) _setError(error.toString());
      }
      return;
    }

    final store = getChatMessageStore(key);
    _generation = store.generation;

    if (store.stoppedByUser) {
      if (options.automatic && !options.userInitiated) return;
      store.stoppedByUser = false;
    }
    if (!options.automatic || options.userInitiated) {
      store.userIntentRevision++;
    }

    if (options.askUserAnswer) {
      _setMessages(key, (prev) {
        for (var i = prev.length - 1; i >= 0; i--) {
          final tcs = prev[i].toolCalls;
          if (!tcs.any(
            (tc) => tc['name'] == 'ask_user' && tc['output'] is! String,
          )) {
            continue;
          }
          final copy = List<ChatMessage>.of(prev);
          copy[i] = _updateMessage(
            prev[i],
            toolCalls: [
              for (final tc in tcs)
                if (tc['name'] == 'ask_user' && tc['output'] is! String)
                  {...tc, 'output': message, 'status': 'done'}
                else
                  tc,
            ],
          );
          return copy;
        }
        return prev;
      });
    }

    final msgId = options.messageId ?? generateChatUuid();
    final userMsg = ChatMessage(
      msgId,
      'user',
      message,
      timestamp: DateTime.now().millisecondsSinceEpoch,
      metadata: Map.unmodifiable({
        if (options.automatic) 'automatic': true,
        if (options.viaDictation) 'viaDictation': true,
        if (attachments.isNotEmpty) 'attachments': attachments,
      }),
    );

    if (options.messageId == null &&
        (_sending || store.streaming || store.remoteStreaming)) {
      if (!options.suppressUserMessage) {
        final queuedMsg = ChatMessage(
          userMsg.id,
          userMsg.role,
          userMsg.content,
          timestamp: userMsg.timestamp,
          queued: true,
          metadata: userMsg.metadata,
        );
        _setMessages(key, (prev) => [...prev, queuedMsg]);
      }
      final queued = ChatQueueEntry(
        message: message,
        attachments: attachments,
        userMsgId: userMsg.id,
        durable: _durableQueue,
        suppressUserMessage: options.suppressUserMessage,
        automatic: options.automatic,
        userInitiated: options.userInitiated,
        viaDictation: options.viaDictation,
      );
      store.pending.add(queued);
      persistChatQueue(_persistence, key, store.pending);

      if (_durableQueue) {
        final queueGeneration = store.generation;
        try {
          await _provider.queue(
            ChatTurn(
              message,
              id: userMsg.id,
              attachments: attachments,
              suppressUserMessage: options.suppressUserMessage,
              automatic: options.automatic,
              userInitiated: options.userInitiated,
              viaDictation: options.viaDictation,
            ),
            (event) {
              if (getChatMessageStore(key).generation != queueGeneration) {
                return;
              }
              if (event.type == 'message' && event.payload['message'] is Map) {
                var accepted = ChatMessage.fromJson(
                  (event.payload['message'] as Map).map(
                    (k, v) => MapEntry(k.toString(), v),
                  ),
                );
                final latestIdx = store.pending.indexWhere(
                  (e) => e.userMsgId == accepted.id,
                );
                if (accepted.queued &&
                    latestIdx >= 0 &&
                    store.pending[latestIdx].accepted) {
                  accepted = _updateMessage(
                    accepted,
                    content: store.pending[latestIdx].message,
                  );
                }
                _appendCompleteMessage(key, accepted);
              } else if (event.type == 'card' && event.payload['card'] is Map) {
                appendCardMessage(
                  event.payload['id'] as String? ?? 'card-${++_idCounter}',
                  (event.payload['timestamp'] as num?)?.toInt() ??
                      DateTime.now().millisecondsSinceEpoch,
                  (event.payload['card'] as Map).map(
                    (k, v) => MapEntry(k.toString(), v),
                  ),
                );
              } else if (event.type == 'error') {
                _setError(event.payload['message'] as String?);
              }
            },
          );
        } catch (error) {
          if (getChatMessageStore(key).generation == queueGeneration) {
            _setError(error.toString());
          }
        }
      }
      return;
    }

    if (!options.suppressUserMessage) {
      _setMessages(
        key,
        (prev) => prev.any((item) => item.id == userMsg.id)
            ? prev
            : [...prev, userMsg],
      );
    }

    _userAborted = false;
    _sending = true;
    _setIsLoading(key, true);
    stopChatRemoteStreamPoll(key);
    _finalizeRemoteStream(key);
    _setError(null);
    _setErrorMeta(null);
    if (!autoRetry) _resetRetry();
    _resetStatusQueue();
    setChatStreamingFlag(_persistence, key);

    final existingQueuedIdx = store.pending.indexWhere(
      (e) => e.userMsgId == userMsg.id,
    );
    ChatQueueEntry? current = ChatQueueEntry(
      message: message,
      attachments: attachments,
      userMsgId: userMsg.id,
      durable:
          existingQueuedIdx >= 0 && store.pending[existingQueuedIdx].durable,
      suppressUserMessage: options.suppressUserMessage,
      automatic: options.automatic,
      userInitiated: options.userInitiated,
      viaDictation: options.viaDictation,
    );

    ({String id, String content})? resumeAfterLoop;
    final sendGeneration = store.generation;
    bool ownsStore() => getChatMessageStore(key).generation == sendGeneration;

    while (current != null) {
      if (!_mounted) break;
      resumeAfterLoop = null;
      if (current.userMsgId != null && !current.durable) {
        final uid = current.userMsgId!;
        _setMessages(
          key,
          (prev) => [
            for (final m in prev)
              m.id == uid
                  ? _updateMessage(
                      m,
                      queued: false,
                      timestamp: DateTime.now().millisecondsSinceEpoch,
                    )
                  : m,
          ],
        );
      }

      var receivedTerminal = false;
      final stream = _createMessageStream(
        key,
        markTerminal: () => receivedTerminal = true,
        retrySend: _ResendTarget(
          message: current.message,
          attachments: current.attachments,
          options: ChatSendOptions(
            suppressUserMessage: current.suppressUserMessage,
            automatic: current.automatic,
            userInitiated: current.userInitiated,
            viaDictation: current.viaDictation,
          ),
          userMsgId: current.userMsgId,
        ),
      );

      var resolvedCleanly = false;
      try {
        await _provider.send(
          ChatTurn(
            current.message,
            id: current.userMsgId,
            attachments: current.attachments,
            suppressUserMessage: current.suppressUserMessage,
            automatic: current.automatic,
            userInitiated: current.userInitiated,
            viaDictation: current.viaDictation,
          ),
          stream.onEvent,
        );
        resolvedCleanly = true;
      } catch (error) {
        if (_mounted) {
          _setError(error.toString());
          stream.finalizeCurrent();
        }
      }

      if (_mounted &&
          ownsStore() &&
          resolvedCleanly &&
          !receivedTerminal &&
          !_userAborted) {
        stream.finalizeCurrent();
        try {
          final history = await _provider.loadHistory();
          if (!ownsStore()) return;
          if (_mounted && history.isNotEmpty) {
            _setMessages(key, (prev) => convergeHistory(prev, history));
          }
          _applyServerMode();
          if (_provider.serverStreaming && history.isNotEmpty) {
            final last = history.last;
            resumeAfterLoop = last.role == 'assistant'
                ? (id: last.id, content: last.content)
                : (id: '', content: '');
          }
        } catch (_) {}
      }

      if (!ownsStore()) return;
      if (_userAborted || getChatMessageStore(key).stoppedByUser) break;
      final sentId = current.userMsgId;
      if (current.durable &&
          store.pending.any((entry) => entry.userMsgId == sentId)) {
        break;
      }
      if (store.pending.isNotEmpty) {
        current = store.pending.first;
        if (!current.durable) store.pending.removeAt(0);
        _setError(null);
        _setErrorMeta(null);
        persistChatQueue(_persistence, key, store.pending);
      } else {
        current = null;
      }
    }

    _sending = false;
    _setIsLoading(key, false);
    clearChatStreamingFlag(_persistence, key);
    persistChatQueue(_persistence, key, store.pending);

    if (resumeAfterLoop != null && _mounted) {
      var target = resumeAfterLoop;
      if (target.id.isEmpty) {
        final placeholderId = 'assistant-${++_idCounter}';
        _setMessages(
          key,
          (prev) => [
            ...prev,
            ChatMessage(
              placeholderId,
              'assistant',
              '',
              timestamp: DateTime.now().millisecondsSinceEpoch,
              streaming: true,
            ),
          ],
        );
        target = (id: placeholderId, content: '');
      }
      final tTarget = target;
      Timer(Duration.zero, () {
        if (_mounted) {
          unawaited(_resumeStream(key, tTarget.id, tTarget.content));
        }
      });
    }
  }

  Future<void> _resumeStream(
    String key,
    String resumeId,
    String existingContent,
  ) async {
    final store = getChatMessageStore(key);
    if (!_mounted || _sending || store.stoppedByUser) return;
    _generation = store.generation;
    final resumeGeneration = store.generation;

    _setMessages(
      key,
      (prev) => [
        for (final m in prev) m.id == resumeId ? m.withStreaming(true) : m,
      ],
    );
    _sending = true;
    _setIsLoading(key, true);
    stopChatRemoteStreamPoll(key);
    _finalizeRemoteStream(key);
    _setError(null);
    _setErrorMeta(null);
    _resetStatusQueue();
    setChatStreamingFlag(_persistence, key);

    for (var i = 0; i < 30; i++) {
      if (!_mounted || !_sending) break;
      await Future<void>.delayed(_resumePollInterval);
      if (!_mounted || !_sending) break;
      try {
        final history = await _provider.loadHistory();
        if (!_mounted) break;
        if (history.isNotEmpty) {
          _setMessages(
            key,
            (prev) => [
              for (final m in convergeHistory(prev, history))
                m.id == resumeId ? m.withStreaming(true) : m,
            ],
          );
        }
        break;
      } catch (_) {}
    }

    if (!_mounted || !_sending) {
      _sending = false;
      _setIsLoading(key, false);
      _setMessages(
        key,
        (prev) => [
          for (final m in prev) m.id == resumeId ? m.withStreaming(false) : m,
        ],
      );
      return;
    }

    _setMessages(
      key,
      (prev) => [
        for (final m in prev) m.id == resumeId ? m.withStreaming(false) : m,
      ],
    );

    var receivedTerminal = false;
    final stream = _createMessageStream(
      key,
      markTerminal: () => receivedTerminal = true,
    );
    try {
      await _provider.send(const ChatTurn(''), stream.onEvent, resume: true);
    } catch (error) {
      if (_mounted) {
        _setError(error.toString());
        stream.finalizeCurrent();
      }
    }

    if (_mounted && !receivedTerminal && !_userAborted) {
      stream.finalizeCurrent();
      try {
        final history = await _provider.loadHistory();
        if (_mounted && history.isNotEmpty) {
          _setMessages(key, (prev) => convergeHistory(prev, history));
        }
      } catch (_) {}
    }

    if (getChatMessageStore(key).generation != resumeGeneration) return;
    _sending = false;
    _setIsLoading(key, false);
    clearChatStreamingFlag(_persistence, key);
    persistChatQueue(_persistence, key, store.pending);
  }

  /// Stops any running stream locally and on the server, preserving partial text.
  void abort() {
    final key = _activeKey;
    final store = getChatMessageStore(key);
    _userAborted = true;
    store.stoppedByUser = true;
    store.userIntentRevision++;
    stopChatRemoteStreamPoll(key);
    _remoteCtx = null;
    _resetRetry();
    try {
      _provider.abort();
    } catch (_) {}
    unawaited(_provider.abortOnServer(userInitiated: true).catchError((_) {}));
    _flushTimer?.cancel();
    _flushTimer = null;
    final fn = _pendingFlush;
    _pendingFlush = null;
    fn?.call();
    store.pending.removeWhere((entry) => !entry.durable);
    _sending = false;
    clearChatStreamingFlag(_persistence, key);
    persistChatQueue(_persistence, key, store.pending);
    _setIsLoading(key, false);
    _setMessages(
      key,
      (prev) => [
        for (final m in prev)
          m.streaming
              ? _updateMessage(
                  m,
                  streaming: false,
                  extraMeta: {'aborted': true},
                )
              : m,
      ],
    );
  }

  /// Clears history on server and locally.
  Future<void> clearHistory() async {
    final key = _activeKey;
    final store = getChatMessageStore(key);
    final clearGeneration = store.generation;
    store.pending.clear();
    _resetRetry();
    clearChatStreamingFlag(_persistence, key);
    persistChatQueue(_persistence, key, const []);
    await _provider.clearHistory();
    if (_mounted && getChatMessageStore(key).generation == clearGeneration) {
      _setMessages(key, (_) => const []);
      store.backgroundTasks = const [];
      store.deliveredQueueIds.clear();
      emitChatStore(key);
      _setError(null);
      _setErrorMeta(null);
    }
  }

  /// Edits a queued message (calling the provider for durable entries).
  Future<void> editQueuedMessage(String msgId, String newContent) async {
    final key = _activeKey;
    final store = getChatMessageStore(key);
    final idx = store.pending.indexWhere((e) => e.userMsgId == msgId);
    final entry = idx >= 0 ? store.pending[idx] : null;
    final generation = store.generation;
    if (entry != null && entry.durable) {
      try {
        await _provider.editQueued(msgId, newContent);
      } catch (error) {
        _setError(error.toString());
        return;
      }
      if (getChatMessageStore(key).generation != generation) return;
      if (!store.pending.any((item) => item.userMsgId == msgId)) return;
    }
    if (entry != null) {
      entry.message = newContent;
      if (entry.durable) entry.accepted = true;
      persistChatQueue(_persistence, key, store.pending);
    }
    _setMessages(
      key,
      (prev) => [
        for (final m in prev)
          m.id == msgId && m.queued
              ? _updateMessage(m, content: newContent)
              : m,
      ],
    );
  }

  /// Deletes a queued message (calling the provider for durable entries).
  Future<void> deleteQueuedMessage(String msgId) async {
    final key = _activeKey;
    final store = getChatMessageStore(key);
    final idx = store.pending.indexWhere((e) => e.userMsgId == msgId);
    final entry = idx >= 0 ? store.pending[idx] : null;
    final generation = store.generation;
    if (entry != null && entry.durable) {
      try {
        await _provider.deleteQueued(msgId);
      } catch (error) {
        _setError(error.toString());
        return;
      }
      if (getChatMessageStore(key).generation != generation) return;
    }
    removeChatQueuedMessage(_persistence, key, msgId);
  }

  /// Removes queued auto-fix messages referencing [filePath].
  void clearQueuedForFile(String filePath) {
    final key = _activeKey;
    final store = getChatMessageStore(key);
    final norm = filePath.replaceFirst(RegExp(r'^/workspace/'), '');
    final toRemove = [
      for (final entry in store.pending)
        if (entry.message.startsWith(_autofixPrefix) &&
            entry.message.contains(norm) &&
            entry.userMsgId != null)
          entry.userMsgId!,
    ];
    for (final id in toRemove) {
      unawaited(deleteQueuedMessage(id));
    }
  }

  /// Reloads history and converges the local store with the server transcript.
  Future<void> reconcileHistory() async {
    final key = _activeKey;
    final store = getChatMessageStore(key);
    final generation = store.generation;
    final intentRevision = store.userIntentRevision;
    final accepted = acceptedChatQueueIds(key);
    try {
      var history = await _provider.loadHistory();
      if (getChatMessageStore(key).generation != generation) return;
      _restoreBackgroundTasks(key);
      _restoreUserStop(key, intentRevision);
      if (_durableQueue) {
        history = restoreChatQueuedMessages(
          _persistence,
          key,
          history,
          acceptedBeforeLoad: accepted,
        );
      }
      if (!_mounted || _sending) return;
      _applyServerMode();
      if (store.streaming) return;
      final prev = store.messages;
      final next = convergeHistory(prev, history);
      final changed =
          next.length != prev.length ||
          [for (var i = 0; i < next.length; i++) !identical(next[i], prev[i])]
              .any((v) => v);
      if (history.isNotEmpty && changed) {
        _setMessages(key, (_) => next);
      }
      if (_provider.serverStreaming && _readOnly) {
        setChatStoreRemoteStreaming(key, true);
        noteRemoteStreamEvent();
        return;
      }
      if (_provider.serverStreaming &&
          history.isNotEmpty &&
          !store.stoppedByUser) {
        final last = history.last;
        if (last.role == 'assistant') {
          unawaited(_resumeStream(key, last.id, last.content));
        } else {
          final placeholderId = 'assistant-${++_idCounter}';
          _setMessages(
            key,
            (p) => [
              ...p,
              ChatMessage(
                placeholderId,
                'assistant',
                '',
                timestamp: DateTime.now().millisecondsSinceEpoch,
                streaming: true,
              ),
            ],
          );
          unawaited(_resumeStream(key, placeholderId, ''));
        }
      }
    } catch (_) {}
  }

  void _loadConversation() {
    final key = _activeKey;
    final store = getChatMessageStore(key);
    final match = RegExp(r'conversationId=([^&]+)').firstMatch(_endpoint);
    final endpointConvId = match?.group(1);
    final isSwitch =
        endpointConvId != null &&
        store.conversationId != null &&
        endpointConvId != store.conversationId;
    if (endpointConvId != null) store.conversationId = endpointConvId;
    if (isSwitch) {
      store.generation++;
      store.stoppedByUser = false;
      stopChatRemoteStreamPoll(key);
      setChatStoreStreaming(key, false);
      setChatStoreMessages(key, (_) => const []);
      store.backgroundTasks = const [];
      store.pending.clear();
      store.deliveredQueueIds.clear();
      persistChatQueue(_persistence, key, const []);
      emitChatStore(key);
    }
    if (_generation != null && _generation != store.generation) {
      _sending = false;
    }
    _generation = store.generation;
    final loadGeneration = store.generation;
    final intentRevision = store.userIntentRevision;

    if (!_loadOnMount) return;

    final persistedQueue = loadPersistedChatQueue(_persistence, key);
    final interrupted = consumeChatStreamingFlag(_persistence, key);
    final accepted = acceptedChatQueueIds(key);

    unawaited(
      _provider
          .loadHistory()
          .then((history) {
            if (!_mounted || store.generation != loadGeneration) return;
            _restoreBackgroundTasks(key);
            _restoreUserStop(key, intentRevision);
            if (_durableQueue) {
              history = restoreChatQueuedMessages(
                _persistence,
                key,
                history,
                acceptedBeforeLoad: accepted,
              );
            }
            final queuedIds = {
              for (final item in history)
                if (item.queued) item.id,
            };
            final restoreQueue = [
              for (final entry in persistedQueue)
                if (!entry.accepted ||
                    (entry.userMsgId != null &&
                        queuedIds.contains(entry.userMsgId)))
                  entry,
            ];

            _applyServerMode();
            final serverFastMode = _provider.metadata['fastMode'];
            if (serverFastMode is bool) setFastMode(serverFastMode);

            if (store.messages.isNotEmpty && (!isSwitch || store.streaming)) {
              return;
            }
            if (history.isNotEmpty) {
              _setMessages(key, (_) => history);
            }

            final serverStreaming = _provider.serverStreaming;
            if (_readOnly) {
              if (serverStreaming && history.isNotEmpty) {
                final last = history.last;
                if (last.role == 'assistant') {
                  _setMessages(
                    key,
                    (prev) => [
                      for (final m in prev)
                        m.id == last.id ? m.withStreaming(true) : m,
                    ],
                  );
                }
                setChatStoreRemoteStreaming(key, true);
                noteRemoteStreamEvent();
              }
              return;
            }

            final shouldResume =
                !store.stoppedByUser &&
                (interrupted || serverStreaming) &&
                history.isNotEmpty;
            if (shouldResume) {
              final last = history.last;
              final ({String id, String content}) target;
              if (last.role == 'assistant') {
                target = (id: last.id, content: last.content);
              } else {
                final placeholderId = 'assistant-${++_idCounter}';
                _setMessages(
                  key,
                  (prev) => [
                    ...prev,
                    ChatMessage(
                      placeholderId,
                      'assistant',
                      '',
                      timestamp: DateTime.now().millisecondsSinceEpoch,
                      streaming: true,
                    ),
                  ],
                );
                target = (id: placeholderId, content: '');
              }
              for (final entry in restoreQueue) {
                if (entry.userMsgId == null ||
                    !store.pending.any((i) => i.userMsgId == entry.userMsgId)) {
                  store.pending.add(entry);
                }
              }
              Timer(Duration.zero, () {
                if (_mounted &&
                    store.generation == loadGeneration &&
                    !store.stoppedByUser) {
                  unawaited(_resumeStream(key, target.id, target.content));
                }
              });
            } else if (restoreQueue.isNotEmpty || store.pending.isNotEmpty) {
              for (final entry in restoreQueue) {
                if (entry.userMsgId == null ||
                    !store.pending.any((i) => i.userMsgId == entry.userMsgId)) {
                  store.pending.add(entry);
                }
              }
              persistChatQueue(_persistence, key, store.pending);
              if (store.stoppedByUser) return;
              final first = store.pending.first;
              if (!first.durable) store.pending.removeAt(0);
              Timer(Duration.zero, () {
                if (_mounted &&
                    store.generation == loadGeneration &&
                    !store.stoppedByUser) {
                  unawaited(
                    _sendMessageInternal(
                      key,
                      first.message,
                      attachments: first.attachments,
                      options: ChatSendOptions(
                        messageId: first.userMsgId,
                        suppressUserMessage: first.suppressUserMessage,
                        automatic: first.automatic,
                        userInitiated: first.userInitiated,
                        viaDictation: first.viaDictation,
                      ),
                    ),
                  );
                }
              });
            }
          })
          .catchError((_) {}),
    );
  }

  /// Starts the session for a mounted view and triggers history hydration.
  VoidCallback connect() {
    _connected = true;
    _mounted = true;
    _loadConversation();
    var disconnected = false;
    return () {
      if (disconnected) return;
      disconnected = true;
      _connected = false;
      _statusTimer?.cancel();
      _statusTimer = null;
      _flushTimer?.cancel();
      _flushTimer = null;
      _mounted = false;
      _clearRetryTimers();
    };
  }

  /// Updates session options, detecting project or conversation switches.
  void update(ChatSessionOptions next) {
    final previousEndpoint = _endpoint;
    _provider = next.provider;
    _endpoint = next.endpoint;
    _projectId = next.projectId;
    _agentName = next.agentName;
    _readOnly = next.readOnly;
    _onFileChange = next.onFileChange;
    _onModeChange = next.onModeChange;
    _onConversationId = next.onConversationId;
    _onStreamEvent = next.onStreamEvent;
    final nextKey = _projectId ?? 'default';
    if (nextKey != _activeKey) {
      _activeKey = nextKey;
      _syncStoreSubscription();
      _notify();
    }
    if (_connected && _endpoint != previousEndpoint) {
      _loadConversation();
    }
  }

  /// Exposed agent display name used for copy interpolation.
  String get agentName => _agentName;
}

/// Creates a [ChatSession].
ChatSession createChatSession(ChatSessionOptions options) =>
    ChatSession(options);
