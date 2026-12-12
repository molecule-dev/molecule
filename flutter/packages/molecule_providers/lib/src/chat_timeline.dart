import 'ai.dart';
import 'chat_history.dart';

enum ChatCardKind { commit, system, activity, tip }

class ChatCard {
  const ChatCard(this.kind, this.id, this.timestamp, this.data);
  final ChatCardKind kind;
  final String id;
  final int timestamp;
  final AiJson data;
}

typedef ChatStamp = ({
  String id,
  int timestamp,
  bool header,
  bool centered,
  bool alwaysShown,
});

class TimelineEntry {
  TimelineEntry.message(ChatMessage this.message) : card = null;
  TimelineEntry.card(ChatCard this.card) : message = null;
  final ChatMessage? message;
  final ChatCard? card;
  int get sortKey {
    final m = message;
    if (m == null) return card!.timestamp;
    if (m.queued) return 9007199254740991;
    if (m.streaming && m.content.isEmpty && m.blocks.isEmpty)
      return 9007199254740990;
    return m.timestamp;
  }

  ChatStamp? get stamp {
    final m = message;
    if (m != null) {
      final header =
          m.role == 'user' && m.metadata['automatic'] != true ||
          m.metadata['teamOnly'] == true;
      if (!header &&
          m.metadata['commitRecord'] == null &&
          m.content.isEmpty &&
          m.blocks.isEmpty &&
          m.toolCalls.isEmpty)
        return null;
      final critical = m.blocks.any(
        (b) =>
            b['type'] == 'resource_limit' ||
            b['type'] == 'verification' && b['status'] == 'error',
      );
      return (
        id: m.id,
        timestamp: m.timestamp,
        header: header,
        centered: false,
        alwaysShown: header || critical,
      );
    }
    final item = card!, data = item.data, variant = data['variant'];
    if (item.kind == ChatCardKind.system && variant == 'help') return null;
    final centered =
        item.kind == ChatCardKind.system &&
        (variant == 'skillsLoaded' ||
            variant == null &&
                data['tone'] == null &&
                data['emphasized'] != true &&
                data['action'] == null &&
                !(data['text'] as String? ?? '').contains('\n'));
    final critical = switch (item.kind) {
      ChatCardKind.commit => data['status'] == 'error',
      ChatCardKind.activity => data['activity']?['status'] == 'failed',
      ChatCardKind.tip => false,
      ChatCardKind.system => variant == null && data['critical'] == true,
    };
    return (
      id: item.id,
      timestamp: item.timestamp,
      header: false,
      centered: centered,
      alwaysShown: critical,
    );
  }
}

/// Visible history and pending messages have separate presentation surfaces.
class ChatTimeline {
  ChatTimeline._(this.entries, this.queued);
  final List<TimelineEntry> entries;
  final List<ChatMessage> queued;
  factory ChatTimeline(
    Iterable<ChatMessage> messages, {
    required AiJson? Function(AiJson event, String id, int timestamp)
    systemCard,
    Iterable<ChatCard> cards = const [],
    String? error,
    AiJson? errorMeta,
    bool? anonymous,
  }) {
    final visible = messages
        .where((m) => m.metadata['hidden'] != true)
        .toList();
    final hashes = {
      for (final m in visible)
        if (m.metadata['commitRecord']?['hash'] case final String hash
            when hash.isNotEmpty)
          hash,
    };
    final stale = errorMeta?['requiresSignup'] == true && anonymous == false;
    final limit = error != null && error.isNotEmpty && !stale
        ? (errorMeta?['limitType'])
        : null;
    final items = <TimelineEntry>[];
    for (final m in visible) {
      if (m.queued) continue;
      final event = m.metadata['cardEvent'];
      if (event is! AiJson) {
        items.add(TimelineEntry.message(m));
        continue;
      }
      final data = systemCard(event, m.id, m.timestamp);
      if (data == null ||
          limit != null &&
              limit != '' &&
              data['variant'] == null &&
              data['coversLimitType'] == limit)
        continue;
      items.add(
        TimelineEntry.card(
          ChatCard(ChatCardKind.system, m.id, m.timestamp, data),
        ),
      );
    }
    final grouped = <ChatCardKind, List<ChatCard>>{};
    for (final card in cards) {
      if (card.kind == ChatCardKind.commit &&
          hashes.contains(card.data['hash']))
        continue;
      (grouped[card.kind] ??= []).add(card);
    }
    for (final kind in ChatCardKind.values) {
      for (final card in grouped[kind] ?? const <ChatCard>[]) {
        items.add(TimelineEntry.card(card));
      }
    }
    // Preserve source order on ties even on platforms with an unstable sort.
    final ordered = items.indexed.toList()
      ..sort((a, b) {
        final byTime = a.$2.sortKey.compareTo(b.$2.sortKey);
        return byTime == 0 ? a.$1.compareTo(b.$1) : byTime;
      });
    return ChatTimeline._(
      List.unmodifiable(ordered.map((e) => e.$2)),
      List.unmodifiable(visible.where((m) => m.queued)),
    );
  }
  static bool planAwaitingUser(List<ChatMessage> messages) =>
      messages.lastOrNull?.toolCalls.any(
        (call) =>
            call['output'] is Map &&
            call['output']['status'] == 'awaiting_response',
      ) ??
      false;
  static bool workVisible({
    bool commandMenu = false,
    bool modelPicker = false,
    bool effortPicker = false,
    bool overlay = false,
    List<Object?> plan = const [],
    List<Object?> tasks = const [],
    bool tests = false,
    bool files = false,
  }) =>
      !(commandMenu || modelPicker || effortPicker || overlay) &&
      (plan.isNotEmpty || tasks.isNotEmpty || tests || files);
}
