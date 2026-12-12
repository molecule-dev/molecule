import 'ai.dart';

class ChatMessage {
  ChatMessage(
    this.id,
    this.role,
    this.content, {
    required this.timestamp,
    this.queued = false,
    this.streaming = false,
    this.toolCalls = const [],
    this.blocks = const [],
    this.metadata = const {},
  });
  final String id, role, content;
  final int timestamp;
  final bool queued, streaming;
  final List<AiJson> toolCalls, blocks;
  final AiJson metadata;

  /// Binding snapshots represent in-memory messages, including running tools.
  /// Decoding a persisted transcript instead synthesizes blocks and statuses.
  factory ChatMessage.fromBinding(AiJson row) => ChatMessage(
    row['id'] as String,
    row['role'] as String,
    row['content'] as String,
    timestamp: (row['timestamp'] as num).toInt(),
    queued: row['queued'] == true,
    streaming: row['isStreaming'] == true,
    toolCalls: (row['toolCalls'] as List?)?.cast<AiJson>() ?? const [],
    blocks: (row['blocks'] as List?)?.cast<AiJson>() ?? const [],
    metadata: Map.unmodifiable(row),
  );

  AiJson toBinding() => {
    ...metadata,
    'id': id,
    'role': role,
    'content': content,
    'timestamp': timestamp,
    if (queued || metadata.containsKey('queued')) 'queued': queued,
    if (streaming || metadata.containsKey('isStreaming'))
      'isStreaming': streaming,
    if (toolCalls.isNotEmpty || metadata.containsKey('toolCalls'))
      'toolCalls': toolCalls,
    if (blocks.isNotEmpty || metadata.containsKey('blocks')) 'blocks': blocks,
  };
  factory ChatMessage.fromJson(AiJson row, {String? fallbackId}) {
    final raw = row['timestamp'];
    final timestamp = raw is num
        ? raw.toInt()
        : DateTime.tryParse(raw?.toString() ?? '')?.millisecondsSinceEpoch ??
              DateTime.now().millisecondsSinceEpoch;
    final tools = <AiJson>[
      for (final call in (row['toolCalls'] as List? ?? const []).cast<AiJson>())
        {
          ...call,
          'status':
              call['output'] is Map &&
                  (call['output'] as Map).containsKey('error')
              ? 'error'
              : 'done',
        },
    ];
    final text = row['content'] as String? ?? '';
    final blocks =
        (row['blocks'] as List?)?.cast<AiJson>() ??
        <AiJson>[
          if (text.isNotEmpty) {'type': 'text', 'content': text},
          for (final tool in tools) {'type': 'tool_call', 'id': tool['id']},
        ];
    return ChatMessage(
      row['id'] ??
          fallbackId ??
          (throw const FormatException('Missing message id')),
      row['role'],
      text,
      timestamp: timestamp,
      queued: row['queued'] == true,
      streaming: row['isStreaming'] == true,
      toolCalls: tools,
      blocks: blocks,
      metadata: Map.unmodifiable(row),
    );
  }
  ChatMessage withStreaming(bool value) => ChatMessage(
    id,
    role,
    content,
    timestamp: timestamp,
    streaming: value,
    queued: queued,
    metadata: metadata,
    toolCalls: toolCalls,
    blocks: blocks,
  );
  AiJson toJson() => {
    ...metadata,
    'id': id,
    'role': role,
    'content': content,
    'timestamp': timestamp,
    'queued': queued,
    'isStreaming': streaming,
    'toolCalls': toolCalls,
    'blocks': blocks,
  };
  int get progress {
    var score = content.length;
    for (final tool in toolCalls) {
      score += 50 + (tool['streamInputChars'] as int? ?? 0);
      final out = tool['output'];
      if (tool.containsKey('output') &&
          !(out is Map &&
              const {
                'blocked_by_hook',
                'awaiting_response',
              }.contains(out['status'])))
        score += 50;
    }
    for (final block in blocks) {
      final text = block['content'];
      score += text is String ? text.length : 10;
    }
    return score;
  }
}

List<ChatMessage> convergeHistory(
  List<ChatMessage> previous,
  List<ChatMessage> history,
) {
  final local = {for (final m in previous) m.id: m};
  ChatMessage merge(ChatMessage server) {
    final old = local[server.id];
    if (old == null || old.queued) return server;
    if (server.queued || old.progress >= server.progress) return old;
    return old.streaming && !server.streaming
        ? server.withStreaming(true)
        : server;
  }

  return [
    for (final m in history) merge(m),
    ...localOnlyMessages(previous, history),
  ];
}

List<ChatMessage> localOnlyMessages(
  List<ChatMessage> previous,
  List<ChatMessage> history,
) {
  final ids = {for (final m in history) m.id};
  final users = {
    for (final m in history)
      if (m.role == 'user') m.content,
  };
  return [
    for (final m in previous)
      if (!ids.contains(m.id) &&
          !(m.role == 'user' && !m.queued && users.contains(m.content)))
        m,
  ];
}
