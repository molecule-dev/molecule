import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';

import 'ai.dart';
import 'chat_history.dart';

/// Neutral, product-agnostic agent name used when the host supplies none.
const String defaultAgentName = 'the assistant';

/// Neutral, product-agnostic host product name used when the host supplies none.
const String defaultProductName = 'the IDE';

/// Display identity for the AI coding agent and host product.
final class AgentIdentity {
  const AgentIdentity({
    this.agentName = defaultAgentName,
    this.productName = defaultProductName,
  });

  final String agentName;
  final String productName;
}

/// Default neutral agent identity.
const AgentIdentity defaultAgentIdentity = AgentIdentity();

/// Agent working mode: plan (read-only research) or execute (full access).
enum ChatMode { plan, execute }

/// Synchronous key/value persistence used to survive a page refresh.
abstract interface class ChatSessionPersistence {
  String? getItem(String key);
  void setItem(String key, String value);
  void removeItem(String key);
}

/// In-memory [ChatSessionPersistence] implementation for VM/non-web runtimes.
final class MemoryChatPersistence implements ChatSessionPersistence {
  final Map<String, String> _values = {};

  @override
  String? getItem(String key) => _values[key];

  @override
  void setItem(String key, String value) => _values[key] = value;

  @override
  void removeItem(String key) => _values.remove(key);

  void clear() => _values.clear();
}

const String _storagePrefix = 'mol-chat-';

/// One message waiting to be delivered behind a running turn.
final class ChatQueueEntry {
  ChatQueueEntry({
    required this.message,
    this.attachments = const [],
    this.userMsgId,
    this.durable = false,
    this.accepted = false,
    this.suppressUserMessage = false,
    this.automatic = false,
    this.userInitiated = false,
    this.viaDictation = false,
  });

  factory ChatQueueEntry.fromJson(Map<String, Object?> json) => ChatQueueEntry(
    message: json['message'] as String? ?? '',
    attachments:
        (json['attachments'] as List<Object?>?)
            ?.whereType<Map<Object?, Object?>>()
            .map((e) => e.map((k, v) => MapEntry(k.toString(), v)))
            .toList() ??
        const [],
    userMsgId: json['userMsgId'] as String?,
    durable: json['durable'] == true,
    accepted: json['accepted'] == true,
    suppressUserMessage: json['suppressUserMessage'] == true,
    automatic: json['automatic'] == true,
    userInitiated: json['userInitiated'] == true,
    viaDictation: json['viaDictation'] == true,
  );

  String message;
  List<AiJson> attachments;
  String? userMsgId;
  bool durable;
  bool accepted;
  bool suppressUserMessage;
  bool automatic;
  bool userInitiated;
  bool viaDictation;

  AiJson toJson() => {
    'message': message,
    if (attachments.isNotEmpty) 'attachments': attachments,
    if (userMsgId != null) 'userMsgId': userMsgId,
    if (durable) 'durable': true,
    if (accepted) 'accepted': true,
    if (suppressUserMessage) 'suppressUserMessage': true,
    if (automatic) 'automatic': true,
    if (userInitiated) 'userInitiated': true,
    if (viaDictation) 'viaDictation': true,
  };
}

/// Limit/billing metadata returned with a chat error for contextual CTAs.
final class ChatErrorMeta {
  const ChatErrorMeta({
    this.limitType,
    this.requiresSignup,
    this.billingAction,
    this.upgradeTier,
  });

  final String? limitType;
  final bool? requiresSignup;
  final String? billingAction;
  final String? upgradeTier;
}

/// Active auto-retry backoff countdown state.
final class ChatRetryCountdown {
  const ChatRetryCountdown({
    required this.secondsRemaining,
    required this.attempt,
  });

  final int secondsRemaining;
  final int attempt;
}

/// State of a detached background task reported by the server.
final class BackgroundTaskState {
  const BackgroundTaskState({
    required this.id,
    required this.command,
    required this.status,
    this.outputChars,
    this.exitCode,
    this.extra = const {},
  });

  factory BackgroundTaskState.fromJson(AiJson json) => BackgroundTaskState(
    id: json['id'] as String? ?? '',
    command: json['command'] as String? ?? '',
    status: json['status'] as String? ?? 'running',
    outputChars: (json['outputChars'] as num?)?.toInt(),
    exitCode: (json['exitCode'] as num?)?.toInt(),
    extra: Map.unmodifiable(json),
  );

  final String id;
  final String command;
  final String status;
  final int? outputChars;
  final int? exitCode;
  final AiJson extra;

  BackgroundTaskState copyWith({int? outputChars}) => BackgroundTaskState(
    id: id,
    command: command,
    status: status,
    outputChars: outputChars ?? this.outputChars,
    exitCode: exitCode,
    extra: extra,
  );
}

/// Derives a tool call's terminal status (`'error'` vs `'done'`) from its output.
String deriveChatToolStatus(Object? output) =>
    output is Map && output.containsKey('error') ? 'error' : 'done';

/// Persists the pending queue for [projectId]. Errors from storage are ignored.
void persistChatQueue(
  ChatSessionPersistence? persistence,
  String projectId,
  List<ChatQueueEntry> queue,
) {
  if (persistence == null) return;
  try {
    final key = '${_storagePrefix}queue-$projectId';
    if (queue.isNotEmpty) {
      persistence.setItem(
        key,
        jsonEncode([for (final entry in queue) entry.toJson()]),
      );
    } else {
      persistence.removeItem(key);
    }
  } catch (_) {}
}

/// Loads any persisted queue for [projectId].
List<ChatQueueEntry> loadPersistedChatQueue(
  ChatSessionPersistence? persistence,
  String projectId,
) {
  if (persistence == null) return [];
  try {
    final raw = persistence.getItem('${_storagePrefix}queue-$projectId');
    if (raw == null || raw.isEmpty) return [];
    final decoded = jsonDecode(raw);
    if (decoded is! List) return [];
    return [
      for (final item in decoded)
        if (item is Map)
          ChatQueueEntry.fromJson(
            item.map((k, v) => MapEntry(k.toString(), v)),
          ),
    ];
  } catch (_) {
    return [];
  }
}

/// Marks [projectId] as actively streaming across refresh.
void setChatStreamingFlag(
  ChatSessionPersistence? persistence,
  String projectId,
) {
  if (persistence == null) return;
  try {
    persistence.setItem('${_storagePrefix}streaming-$projectId', '1');
  } catch (_) {}
}

/// Clears the persisted streaming flag for [projectId].
void clearChatStreamingFlag(
  ChatSessionPersistence? persistence,
  String projectId,
) {
  if (persistence == null) return;
  try {
    persistence.removeItem('${_storagePrefix}streaming-$projectId');
  } catch (_) {}
}

/// Reads and clears the persisted streaming flag, returning true if interrupted.
bool consumeChatStreamingFlag(
  ChatSessionPersistence? persistence,
  String projectId,
) {
  if (persistence == null) return false;
  try {
    final key = '${_storagePrefix}streaming-$projectId';
    final val = persistence.getItem(key);
    persistence.removeItem(key);
    return val == '1';
  } catch (_) {
    return false;
  }
}

/// Project-keyed live transcript store shared across mounted views/sessions.
final class ChatMessageStore {
  List<ChatMessage> messages = const [];
  List<BackgroundTaskState> backgroundTasks = const [];
  List<ChatQueueEntry> pending = [];
  final Set<String> deliveredQueueIds = {};
  bool streaming = false;
  bool remoteStreaming = false;
  bool stoppedByUser = false;
  int userIntentRevision = 0;
  Timer? remotePollTimer;
  final Set<VoidCallback> listeners = {};
  String? conversationId;
  int generation = 0;
}

final Map<String, ChatMessageStore> _stores = {};

/// Returns (creating if needed) the shared store for [key].
ChatMessageStore getChatMessageStore(String key) =>
    _stores.putIfAbsent(key, ChatMessageStore.new);

/// Clears every shared message store and cancels active remote-stream polls.
void clearChatMessageStores() {
  for (final store in _stores.values) {
    store.remotePollTimer?.cancel();
    store.remotePollTimer = null;
  }
  _stores.clear();
}

/// Notifies all listeners of store [key].
void emitChatStore(String key) {
  final store = _stores[key];
  if (store == null) return;
  for (final listener in List<VoidCallback>.of(store.listeners)) {
    listener();
  }
}

/// Updates the messages list of store [key] and notifies subscribers.
void setChatStoreMessages(
  String key,
  List<ChatMessage> Function(List<ChatMessage> prev) updater,
) {
  final store = getChatMessageStore(key);
  store.messages = List<ChatMessage>.unmodifiable(updater(store.messages));
  emitChatStore(key);
}

/// Merges conversation-level background task states monotonically by id.
void mergeChatBackgroundTasks(String key, List<BackgroundTaskState> tasks) {
  final store = getChatMessageStore(key);
  final next = <String, BackgroundTaskState>{
    for (final task in store.backgroundTasks) task.id: task,
  };
  for (final task in tasks) {
    final previous = next[task.id];
    if (previous != null &&
        previous.status != 'running' &&
        task.status == 'running') {
      continue;
    }
    next[task.id] = previous?.outputChars != null
        ? task.copyWith(
            outputChars: math.max(
              previous!.outputChars!,
              task.outputChars ?? 0,
            ),
          )
        : task;
  }
  store.backgroundTasks = List<BackgroundTaskState>.unmodifiable(next.values);
  emitChatStore(key);
}

/// Returns queued message ids already confirmed accepted by the server.
Set<String> acceptedChatQueueIds(String key) => {
  for (final entry in getChatMessageStore(key).pending)
    if (entry.accepted && entry.userMsgId != null) entry.userMsgId!,
};

/// Reconciles durable queue handles against fresh server [history].
List<ChatMessage> restoreChatQueuedMessages(
  ChatSessionPersistence? persistence,
  String key,
  List<ChatMessage> history, {
  Set<String> acceptedBeforeLoad = const {},
}) {
  final store = getChatMessageStore(key);
  final queuedIds = {
    for (final message in history)
      if (message.queued) message.id,
  };
  final removed = {
    for (final id in acceptedBeforeLoad)
      if (!queuedIds.contains(id)) id,
  };
  store.deliveredQueueIds.addAll(removed);
  store.pending.removeWhere(
    (entry) => entry.userMsgId != null && removed.contains(entry.userMsgId),
  );
  if (removed.isNotEmpty) {
    setChatStoreMessages(
      key,
      (messages) => [
        for (final m in messages)
          if (!m.queued || !removed.contains(m.id)) m,
      ],
    );
  }
  for (final message in history) {
    if (message.role != 'user') continue;
    final idx = store.pending.indexWhere((e) => e.userMsgId == message.id);
    if (message.queued) {
      if (store.deliveredQueueIds.contains(message.id)) continue;
      if (idx >= 0) {
        store.pending[idx].accepted = true;
      } else {
        store.pending.add(
          ChatQueueEntry(
            message: message.content,
            userMsgId: message.id,
            durable: true,
            accepted: true,
            automatic: message.metadata['automatic'] == true,
            viaDictation: message.metadata['viaDictation'] == true,
          ),
        );
      }
    } else {
      store.pending.removeWhere((e) => e.userMsgId == message.id);
    }
  }
  persistChatQueue(persistence, key, store.pending);
  return [
    for (final message in history)
      if (!message.queued || !store.deliveredQueueIds.contains(message.id))
        message,
  ];
}

/// Removes a queued message from store and persistence and guards delayed echoes.
void removeChatQueuedMessage(
  ChatSessionPersistence? persistence,
  String key,
  String messageId,
) {
  final store = getChatMessageStore(key);
  store.pending.removeWhere((entry) => entry.userMsgId == messageId);
  store.deliveredQueueIds.add(messageId);
  persistChatQueue(persistence, key, store.pending);
  setChatStoreMessages(
    key,
    (messages) => [
      for (final m in messages)
        if (m.id != messageId || !m.queued) m,
    ],
  );
}

/// Updates the local streaming flag on store [key].
void setChatStoreStreaming(String key, bool streaming) {
  final store = getChatMessageStore(key);
  if (store.streaming != streaming) {
    store.streaming = streaming;
    emitChatStore(key);
  }
}

/// Updates the remote streaming flag on store [key].
void setChatStoreRemoteStreaming(String key, bool remoteStreaming) {
  final store = getChatMessageStore(key);
  if (store.remoteStreaming != remoteStreaming) {
    store.remoteStreaming = remoteStreaming;
    emitChatStore(key);
  }
}

/// Cancels any active remote-stream poll for [key] and clears `remoteStreaming`.
void stopChatRemoteStreamPoll(String key) {
  final store = getChatMessageStore(key);
  store.remotePollTimer?.cancel();
  store.remotePollTimer = null;
  setChatStoreRemoteStreaming(key, false);
}

const int _remoteStreamPollMax = 100;

/// Single-flight confirmation & reconciliation poll for a remote backend turn.
void startChatRemoteStreamPoll(
  String key,
  Future<({bool streaming, List<ChatMessage> history})> Function()
  fetchRemoteState, {
  Duration interval = const Duration(seconds: 3),
}) {
  final store = getChatMessageStore(key);
  if (store.streaming || store.remotePollTimer != null) return;

  Future<void> poll(int iteration) async {
    final s = getChatMessageStore(key);
    if (s.streaming ||
        s.listeners.isEmpty ||
        iteration >= _remoteStreamPollMax) {
      s.remotePollTimer = null;
      setChatStoreRemoteStreaming(key, false);
      return;
    }
    var active = s.remoteStreaming;
    try {
      final result = await fetchRemoteState();
      if (result.history.isNotEmpty && !s.streaming) {
        setChatStoreMessages(
          key,
          (prev) => convergeHistory(prev, result.history),
        );
      }
      active = result.streaming;
    } catch (_) {
      active = s.remoteStreaming;
    }
    setChatStoreRemoteStreaming(key, active);
    if (!active) {
      s.remotePollTimer = null;
      return;
    }
    s.remotePollTimer = Timer(interval, () => unawaited(poll(iteration + 1)));
  }

  store.remotePollTimer = Timer(Duration.zero, () => unawaited(poll(0)));
}
