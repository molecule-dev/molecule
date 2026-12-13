import 'dart:math' as math;
import 'dart:ui' show Color;

import 'package:molecule_core/molecule_core.dart';

import '../ai.dart';
import '../chat_history.dart';
import '../framework_bindings.dart';
import '../ide_picker.dart';
import '../models.dart';
import 'panels.dart';

// ---------------------------------------------------------------------------
// Safe Markdown link scheme allowlist
// ---------------------------------------------------------------------------

/// Allows `http:`, `https:`, `mailto:`, protocol-relative `//`, leading `/`
/// preview routes, and relative paths without a scheme; blocks `javascript:`,
/// `data:`, `vbscript:`, etc.
bool isSafeChatLinkUrl(String href) {
  final trimmed = href.trim();
  if (trimmed.isEmpty) return false;
  if (trimmed.startsWith('/') ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('?')) {
    return true;
  }
  final lower = trimmed.toLowerCase();
  if (lower.startsWith('http://') ||
      lower.startsWith('https://') ||
      lower.startsWith('mailto:')) {
    return true;
  }
  final colon = trimmed.indexOf(':');
  final slash = trimmed.indexOf('/');
  // A bare relative path has no scheme before its first slash.
  return colon < 0 || (slash >= 0 && slash < colon);
}

// ---------------------------------------------------------------------------
// Activity utilities (activity-utilities.ts)
// ---------------------------------------------------------------------------

enum ActivityType { email, sms, push, webhook, channel }

enum ActivityStatus { captured, sent, delivered, failed }

class ActivityRecord {
  const ActivityRecord({
    required this.id,
    required this.type,
    required this.status,
    required this.timestamp,
    this.recipient,
    this.summary,
    this.payload,
    this.result,
  });

  final String id;
  final ActivityType type;
  final ActivityStatus status;
  final String timestamp;
  final String? recipient;
  final String? summary;
  final Object? payload;
  final Object? result;
}

const List<ActivityType> activityTypes = ActivityType.values;

String activityIconName(ActivityType type) => switch (type) {
  ActivityType.email => 'mail',
  ActivityType.sms => 'chat',
  ActivityType.push => 'bell',
  ActivityType.webhook => 'link',
  ActivityType.channel => 'hash',
};

String activityTypeLabel(ActivityType type) => switch (type) {
  ActivityType.email => t('ide.activity.type.email', defaultValue: 'Email'),
  ActivityType.sms => t('ide.activity.type.sms', defaultValue: 'SMS'),
  ActivityType.push => t('ide.activity.type.push', defaultValue: 'Push'),
  ActivityType.webhook => t(
    'ide.activity.type.webhook',
    defaultValue: 'Webhooks',
  ),
  ActivityType.channel => t(
    'ide.activity.type.channel',
    defaultValue: 'Channel',
  ),
};

String activityStatusLabel(ActivityStatus status) => switch (status) {
  ActivityStatus.captured => t(
    'ide.activity.status.captured',
    defaultValue: 'Captured',
  ),
  ActivityStatus.sent => t('ide.activity.status.sent', defaultValue: 'Sent'),
  ActivityStatus.delivered => t(
    'ide.activity.status.delivered',
    defaultValue: 'Delivered',
  ),
  ActivityStatus.failed => t(
    'ide.activity.status.failed',
    defaultValue: 'Failed',
  ),
};

({Color fg, Color bg}) activityStatusColors(ActivityStatus status) =>
    switch (status) {
      ActivityStatus.failed => (
        fg: const Color(0xFFF85149),
        bg: const Color(0x1FF85149),
      ),
      ActivityStatus.delivered => (
        fg: const Color(0xFF3FB950),
        bg: const Color(0x1F3FB950),
      ),
      ActivityStatus.sent => (
        fg: const Color(0xFF4070E0),
        bg: const Color(0x1F4070E0),
      ),
      ActivityStatus.captured => (
        fg: const Color(0xFFD4A017),
        bg: const Color(0x1FEAB308),
      ),
    };

String activitySummaryLine(ActivityRecord activity) {
  final summary = activity.summary?.trim();
  final base = (summary != null && summary.isNotEmpty)
      ? summary
      : t(
          'ide.activity.defaultSummary',
          values: {'type': activityTypeLabel(activity.type)},
          defaultValue: '{{type}} captured',
        );
  final recipient = activity.recipient?.trim();
  return recipient != null && recipient.isNotEmpty
      ? '$base → $recipient'
      : base;
}

ActivityRecord activityFromEvent(Map<String, Object?> raw) {
  final rawType = raw['type']?.toString();
  final type =
      ActivityType.values.where((v) => v.name == rawType).firstOrNull ??
      ActivityType.webhook;
  final rawStatus = raw['status']?.toString();
  final status =
      ActivityStatus.values.where((v) => v.name == rawStatus).firstOrNull ??
      ActivityStatus.captured;
  return ActivityRecord(
    id:
        (raw['id'] as String?) ??
        DateTime.now().microsecondsSinceEpoch.toString(),
    type: type,
    status: status,
    recipient: raw['recipient'] as String?,
    summary: raw['summary'] as String?,
    timestamp:
        (raw['timestamp'] as String?) ??
        DateTime.now().toUtc().toIso8601String(),
    payload: raw['payload'],
    result: raw['result'],
  );
}

List<ActivityRecord> filterActivitiesByType(
  List<ActivityRecord> activities,
  ActivityType? type,
) => type == null
    ? activities
    : activities.where((a) => a.type == type).toList();

// ---------------------------------------------------------------------------
// Auto-commit utilities (chat-autocommit-utilities.ts)
// ---------------------------------------------------------------------------

class AutoCommitState {
  const AutoCommitState({required this.intervalSeconds, this.remaining});

  final int intervalSeconds;
  final int? remaining;

  @override
  bool operator ==(Object other) =>
      other is AutoCommitState &&
      other.intervalSeconds == intervalSeconds &&
      other.remaining == remaining;

  @override
  int get hashCode => Object.hash(intervalSeconds, remaining);
}

sealed class AutoCommitAction {
  const AutoCommitAction();
}

final class AutoCommitSet extends AutoCommitAction {
  const AutoCommitSet(this.seconds);
  final int seconds;
}

final class AutoCommitHydrate extends AutoCommitAction {
  const AutoCommitHydrate(this.seconds);
  final int seconds;
}

final class AutoCommitReset extends AutoCommitAction {
  const AutoCommitReset();
}

final class AutoCommitTick extends AutoCommitAction {
  const AutoCommitTick();
}

final class AutoCommitFired extends AutoCommitAction {
  const AutoCommitFired();
}

const AutoCommitState autoCommitDisabled = AutoCommitState(
  intervalSeconds: 0,
  remaining: null,
);
const int defaultAutoCommitSeconds = 5;
const int autoCommitCountdownVisibleSeconds = 3;

bool isAutoCommitCountdownVisible(AutoCommitState state) =>
    state.remaining != null &&
    state.remaining! <= autoCommitCountdownVisibleSeconds;

int resolveAutoCommitSeconds(Object? saved) {
  if (saved is num && saved.isFinite) {
    return math.max(0, saved.floor());
  }
  return defaultAutoCommitSeconds;
}

AutoCommitState autoCommitReducer(
  AutoCommitState state,
  AutoCommitAction action,
) => switch (action) {
  AutoCommitSet(:final seconds) =>
    seconds <= 0
        ? autoCommitDisabled
        : AutoCommitState(intervalSeconds: seconds, remaining: seconds),
  AutoCommitHydrate(:final seconds) =>
    seconds <= 0
        ? autoCommitDisabled
        : AutoCommitState(intervalSeconds: seconds, remaining: null),
  AutoCommitReset() =>
    state.intervalSeconds <= 0
        ? state
        : AutoCommitState(
            intervalSeconds: state.intervalSeconds,
            remaining: state.intervalSeconds,
          ),
  AutoCommitTick() =>
    state.remaining == null || state.remaining == 0
        ? state
        : AutoCommitState(
            intervalSeconds: state.intervalSeconds,
            remaining: math.max(0, state.remaining! - 1),
          ),
  AutoCommitFired() =>
    state.intervalSeconds <= 0
        ? state
        : AutoCommitState(
            intervalSeconds: state.intervalSeconds,
            remaining: null,
          ),
};

bool isAutoCommitEnabled(AutoCommitState state) => state.intervalSeconds > 0;
bool isAutoCommitArmed(AutoCommitState state) => state.remaining != null;
bool isAutoCommitDue(AutoCommitState state) => state.remaining == 0;

({int? seconds})? parseAutoCommitCommand(String input) {
  final match = RegExp(
    r'^\/autocommit(?:\s+(\d+))?$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  final raw = match.group(1);
  return (seconds: raw == null ? null : int.parse(raw));
}

String formatAutoCommitBadge(AutoCommitState state) =>
    state.remaining == null ? '' : '${state.remaining}s';

// ---------------------------------------------------------------------------
// Card event & style helpers (chat-card-event-utilities.ts, chat-card-style.ts)
// ---------------------------------------------------------------------------

const Color chatCardNeutralAccent = Color(0xFF6B7280);
const double chatCardIconSize = 16.0;
const String cardSegmentSlot = '__SLOT__';

List<Object> cardSegmentsAround(String template, Object slot) {
  final parts = template.split(cardSegmentSlot);
  if (parts.length == 1) return [template];
  return [
    for (var i = 0; i < parts.length; i++) ...[
      if (parts[i].isNotEmpty) parts[i],
      if (i < parts.length - 1) slot,
    ],
  ];
}

Color chatCardToneAccent(ChatEventCardTone? tone) => switch (tone) {
  ChatEventCardTone.info => const Color(0xFF3B82F6),
  ChatEventCardTone.gold => const Color(0xFFF59E0B),
  ChatEventCardTone.upgrade => const Color(0xFFD97706),
  ChatEventCardTone.success => const Color(0xFF10B981),
  ChatEventCardTone.signup => const Color(0xFF6366F1),
  null => chatCardNeutralAccent,
};

ChatEventCard? cardEventToSystemCard(Map<String, Object?> event) {
  final name = event['name'] as String?;
  final data = event['data'] is Map
      ? Map<String, Object?>.from(event['data'] as Map)
      : null;
  if (name != null) {
    final factory = getCustomEventCardFactory(name);
    if (factory != null) return factory(data);
  }
  final text = event['text'] as String?;
  if (text == null || text.isEmpty) return null;
  final rawTone = event['tone'] as String?;
  final tone = rawTone == null
      ? null
      : ChatEventCardTone.values.where((v) => v.name == rawTone).firstOrNull;
  return ChatEventCard(
    text: text,
    tone: tone,
    emphasized: event['emphasized'] == true || tone != null,
    critical: event['critical'] == true,
    coversLimitType: event['coversLimitType'] as String?,
  );
}

// ---------------------------------------------------------------------------
// Commit utilities (chat-commit-utilities.ts)
// ---------------------------------------------------------------------------

String stripCommitCoauthorTrailer(String message) => message.replaceFirst(
  RegExp(r'\s*\nCo-authored-by:[\s\S]*$', caseSensitive: false),
  '',
);

// ---------------------------------------------------------------------------
// Composer utilities (chat-composer-utilities.ts)
// ---------------------------------------------------------------------------

String chatDraftStorageKey(String projectId) => 'mol_chat_draft_$projectId';
String chatConversationStorageKey(String projectId) =>
    'mol_chat_conv_$projectId';

int wrapIndex(int index, int delta, int length) {
  if (length <= 0) return -1;
  return ((index + delta) % length + length) % length;
}

List<String> rankFileMentionEntries(
  List<String> files,
  String query, {
  int limit = 20,
}) {
  final q = query.trim();
  if (q.isEmpty) return files.take(limit).toList();
  final scored = [
    for (final (i, f) in files.indexed)
      (index: i, path: f, score: fuzzyScore(q, f)),
  ]..removeWhere((r) => r.score < 0);
  scored.sort(
    (a, b) => a.score == b.score
        ? a.index.compareTo(b.index)
        : b.score.compareTo(a.score),
  );
  return scored.take(limit).map((r) => r.path).toList();
}

String buildFileMentionBlock(String path, String content) =>
    '--- $path ---\n$content\n--- end $path ---';

String buildExplainPrompt(String arg) => arg.trim().isEmpty
    ? 'Explain how this project is structured and works.'
    : 'Explain the following in detail: ${arg.trim()}';

String buildLintPrompt(String arg) => arg.trim().isEmpty
    ? 'Run the linter and fix any reported issues.'
    : 'Run the linter on ${arg.trim()} and fix any reported issues.';

typedef LimitRefusal = ({
  String? limitType,
  bool requiresSignup,
  String? billingAction,
  String? upgradeTier,
});

LimitRefusal? limitRefusalFromError(AiJson? errorMeta) {
  if (errorMeta == null) return null;
  final limitType = errorMeta['limitType'] as String?;
  final requiresSignup = errorMeta['requiresSignup'] == true;
  final billingAction = errorMeta['billingAction'] as String?;
  final upgradeTier = errorMeta['upgradeTier'] as String?;
  if (limitType == null && !requiresSignup && billingAction == null) {
    return null;
  }
  return (
    limitType: limitType,
    requiresSignup: requiresSignup,
    billingAction: billingAction,
    upgradeTier: upgradeTier,
  );
}

enum ComposerSubmitKind { empty, slashCommand, sideChannel, message }

typedef ComposerSubmitRoute = ({
  ComposerSubmitKind kind,
  String text,
  String? commandId,
  String args,
});

ComposerSubmitRoute routeComposerSubmit(
  String rawInput, {
  List<CommandDef> commands = ideCommands,
}) {
  final text = rawInput.trim();
  if (text.isEmpty) {
    return (
      kind: ComposerSubmitKind.empty,
      text: '',
      commandId: null,
      args: '',
    );
  }
  if (matchesSideChannelCommand(commands, text)) {
    final match = RegExp(r'^\/([a-zA-Z0-9_-]+)(?:\s+(.*))?$').firstMatch(text);
    return (
      kind: ComposerSubmitKind.sideChannel,
      text: text,
      commandId: match?.group(1)?.toLowerCase(),
      args: (match?.group(2) ?? '').trim(),
    );
  }
  if (text.startsWith('/')) {
    final match = RegExp(r'^\/([a-zA-Z0-9_-]+)(?:\s+(.*))?$').firstMatch(text);
    if (match != null) {
      final token = match.group(1)!.toLowerCase();
      final def = commands
          .where(
            (c) =>
                c.id.toLowerCase() == token ||
                c.aliases.any((a) => a.toLowerCase() == token),
          )
          .firstOrNull;
      if (def != null) {
        return (
          kind: ComposerSubmitKind.slashCommand,
          text: text,
          commandId: def.id,
          args: (match.group(2) ?? '').trim(),
        );
      }
    }
  }
  return (
    kind: ComposerSubmitKind.message,
    text: text,
    commandId: null,
    args: '',
  );
}

// ---------------------------------------------------------------------------
// Cost utilities (chat-cost-utilities.ts)
// ---------------------------------------------------------------------------

class ChatUsageTokens {
  const ChatUsageTokens({
    required this.inputTokens,
    required this.outputTokens,
    this.cacheReadInputTokens = 0,
    this.cacheCreationInputTokens = 0,
  });

  final num inputTokens;
  final num outputTokens;
  final num cacheReadInputTokens;
  final num cacheCreationInputTokens;
}

String formatTokenTotal(num n) {
  if (!n.isFinite || n <= 0) return '0';
  if (n >= 1000000) return '${(n / 1000000).toStringAsFixed(1)}M';
  if (n >= 1000) return '${(n / 1000).toStringAsFixed(1)}K';
  return n.round().toString();
}

num cachedPromptTokens(ChatUsageTokens usage) =>
    (usage.cacheReadInputTokens.isFinite ? usage.cacheReadInputTokens : 0) +
    (usage.cacheCreationInputTokens.isFinite
        ? usage.cacheCreationInputTokens
        : 0);

num totalPromptTokens(ChatUsageTokens usage) =>
    (usage.inputTokens.isFinite ? usage.inputTokens : 0) +
    cachedPromptTokens(usage);

// ---------------------------------------------------------------------------
// Effort utilities (chat-effort-utilities.ts)
// ---------------------------------------------------------------------------

enum EffortMode { plan, execute }

sealed class EffortCommand {
  const EffortCommand();
}

final class EffortSetCommand extends EffortCommand {
  const EffortSetCommand(this.arg, {this.mode});
  final String arg;
  final EffortMode? mode;
}

final class EffortMenuCommand extends EffortCommand {
  const EffortMenuCommand({this.mode});
  final EffortMode? mode;
}

final class EffortQueryCommand extends EffortCommand {
  const EffortQueryCommand({this.mode});
  final EffortMode? mode;
}

final class EffortInvalidCommand extends EffortCommand {
  const EffortInvalidCommand(this.arg);
  final String arg;
}

EffortCommand? parseEffortCommand(String input) {
  final match = RegExp(
    r'^\/effort(?:\s+(.*))?$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  final tokens = (match.group(1) ?? '')
      .trim()
      .split(RegExp(r'\s+'))
      .where((s) => s.isNotEmpty)
      .toList();
  EffortMode? mode;
  final rest = <String>[];
  for (final token in tokens) {
    final lower = token.toLowerCase();
    if (lower == '--plan') {
      mode = EffortMode.plan;
    } else if (lower == '--execute') {
      mode = EffortMode.execute;
    } else {
      rest.add(token);
    }
  }
  if (rest.isEmpty) return EffortMenuCommand(mode: mode);
  if (rest.length > 1) return EffortInvalidCommand(rest.join(' '));
  if (rest.first == '?') return EffortQueryCommand(mode: mode);
  return EffortSetCommand(rest.first, mode: mode);
}

String? resolveEffortArg(String arg, List<String> levels) {
  final lower = arg.toLowerCase();
  return levels.where((l) => l.toLowerCase() == lower).firstOrNull;
}

List<AppModelDefinition> modelsSupportingEffort(
  List<AppModelDefinition> models,
) => models
    .where(
      (m) =>
          m.data['supportsThinking'] == true &&
          m.data['thinkingConfigurable'] == true,
    )
    .toList();

List<String> effortLevelsForModel(AppModelDefinition? model) =>
    model?.effortOptions ?? const [];

List<String> effortPickerVisibleOptions(String text, List<String> options) {
  final parsed = parseEffortCommand(text);
  final q = parsed is EffortSetCommand ? parsed.arg.toLowerCase() : '';
  if (q.isEmpty) return List.of(options);
  return options.where((o) => o.toLowerCase().contains(q)).toList();
}

String effortModeStatusLine(
  EffortMode mode,
  AppModelDefinition? model,
  String? currentEffort,
) {
  final options = effortLevelsForModel(model);
  final current = model?.nativeEffortName(currentEffort);
  if (current == null || options.isEmpty) {
    return t(
      'ide.chat.effort.modeFixed',
      values: {'mode': mode.name, 'model': model?.label ?? '?'},
      defaultValue:
          '  {{mode}} ({{model}}): fixed — this model has one reasoning mode',
    );
  }
  return t(
    'ide.chat.effort.modeLine',
    values: {
      'mode': mode.name,
      'model': model?.label ?? '?',
      'current': current,
      'levels': options.join(', '),
    },
    defaultValue: '  {{mode}} ({{model}}): {{current}} — available: {{levels}}',
  );
}

// ---------------------------------------------------------------------------
// Format utilities (chat-format-utilities.ts)
// ---------------------------------------------------------------------------

String relativeTime(String iso, {DateTime? now}) {
  final parsed = DateTime.tryParse(iso);
  if (parsed == null) return '';
  final diffMs = (now ?? DateTime.now()).difference(parsed).inMilliseconds;
  final min = diffMs ~/ 60000;
  if (min < 1) return 'just now';
  if (min < 60) return '${min}m ago';
  final h = min ~/ 60;
  if (h < 24) return '${h}h ago';
  return '${h ~/ 24}d ago';
}

String allowanceResetCountdown(int resetAtMs, {DateTime? now}) {
  final current = now ?? DateTime.now();
  final diffMs = resetAtMs - current.millisecondsSinceEpoch;
  if (diffMs <= 0) {
    return t('ide.chat.resetSoon', defaultValue: 'soon');
  }
  final hours = diffMs / 3600000;
  if (hours < 1) {
    return t('ide.chat.resetUnderHour', defaultValue: 'in under an hour');
  }
  if (hours >= 24) {
    final days = (hours / 24).round();
    if (days <= 1) {
      return t('ide.chat.resetTomorrow', defaultValue: 'tomorrow');
    }
    return t(
      'ide.chat.resetInDays',
      values: {'days': days},
      defaultValue: 'in about {{days}} days',
    );
  }
  final rounded = hours.round();
  final target = DateTime.fromMillisecondsSinceEpoch(resetAtMs);
  final laterLocalDay =
      target.year != current.year ||
      target.month != current.month ||
      target.day != current.day;
  if (laterLocalDay && rounded >= 6) {
    return t('ide.chat.resetTomorrow', defaultValue: 'tomorrow');
  }
  return t(
    'ide.chat.resetInHours',
    values: {'hours': rounded},
    defaultValue: 'in about {{hours}} hours',
  );
}

String formatByteSize(num bytes) {
  if (!bytes.isFinite || bytes < 0) return '0B';
  if (bytes < 1024) return '${bytes.toInt()}B';
  if (bytes < 1048576) return '${(bytes / 1024).round()}KB';
  return '${(bytes / 1048576).toStringAsFixed(1)}MB';
}

String formatThinkingDuration(num ms) {
  if (!ms.isFinite || ms < 1000) {
    return t('ide.chat.thoughtBriefly', defaultValue: 'Thought briefly');
  }
  final seconds = (ms / 1000).round();
  if (seconds < 60) {
    return seconds == 1
        ? t(
            'ide.chat.thoughtForSecond',
            values: {'count': 1},
            defaultValue: 'Thought for 1 second',
          )
        : t(
            'ide.chat.thoughtForSeconds',
            values: {'count': seconds},
            defaultValue: 'Thought for {{count}} seconds',
          );
  }
  final minutes = (seconds / 60).round();
  return minutes == 1
      ? t(
          'ide.chat.thoughtForMinute',
          values: {'count': 1},
          defaultValue: 'Thought for 1 minute',
        )
      : t(
          'ide.chat.thoughtForMinutes',
          values: {'count': minutes},
          defaultValue: 'Thought for {{count}} minutes',
        );
}

String panelOverlayHeading(String overlay) => switch (overlay) {
  'skills' => t('ide.chat.skills.heading', defaultValue: 'Skills'),
  'scripts' => t('ide.chat.scripts.heading', defaultValue: 'Scripts'),
  'tests' => t('ide.tests.heading', defaultValue: 'Tests'),
  _ => t('ide.chat.settings.heading', defaultValue: 'Settings'),
};

String? streamingActivityLabel(ChatMessage message) {
  if (message.blocks.isEmpty) return null;
  final last = message.blocks.last;
  if (last['type'] == 'thinking') {
    return t('ide.chat.activity.thinking', defaultValue: 'Synthesizing');
  }
  if (last['type'] != 'tool_call') return null;
  final tc = message.toolCalls.where((c) => c['id'] == last['id']).firstOrNull;
  if (tc == null) return null;
  final name = tc['name'] as String? ?? '';
  final inp = tc['input'] is Map
      ? Map<String, Object?>.from(tc['input'] as Map)
      : const <String, Object?>{};
  String clip(String? s, [int max = 48]) =>
      s != null && s.length > max ? '${s.substring(0, max)}…' : (s ?? '');
  return switch (name) {
    'read_file' => () {
      final files = readFilePaths(inp);
      final more = files.length > 1 ? ' +${files.length - 1}' : '';
      return '${t('ide.chat.activity.reading', defaultValue: 'Reading')} ${files.isEmpty ? '' : pathBasename(files.first)}$more';
    }(),
    'write_file' =>
      '${t('ide.chat.activity.writing', defaultValue: 'Writing')} ${pathBasename(toolStr(inp['path']))}',
    'edit_file' =>
      '${t('ide.chat.activity.editing', defaultValue: 'Editing')} ${pathBasename(toolStr(inp['path']))}',
    'search_files' =>
      '${t('ide.chat.activity.searching', defaultValue: 'Searching')} ${clip(toolStr(inp['query']))}',
    'list_files' || 'find_files' => t(
      'ide.chat.activity.exploring',
      defaultValue: 'Exploring files',
    ),
    'exec_command' =>
      '${t('ide.chat.activity.running', defaultValue: 'Running')} ${clip(toolStr(inp['command']))}',
    'save_plan' => t(
      'ide.chat.activity.writingPlan',
      defaultValue: 'Writing the plan',
    ),
    'sandbox_fetch' =>
      '${t('ide.chat.activity.fetching', defaultValue: 'Fetching')} ${clip(toolStr(inp['url']))}',
    'set_mode' => t(
      'ide.chat.activity.switching',
      defaultValue: 'Switching mode',
    ),
    _ => null,
  };
}

// ---------------------------------------------------------------------------
// Help utilities (chat-help-utilities.ts)
// ---------------------------------------------------------------------------

typedef HelpEntry = ({String id, String icon, String key, String defaultValue});

const ({String key, String defaultValue}) helpIntro = (
  key: 'ide.chat.help.intro',
  defaultValue: "{{agentName}} is {{productName}}'s AI coding agent. Describe what you want to build and it will scaffold, code, and iterate with you.",
);

const List<HelpEntry> helpModes = [
  (
    id: 'discovery',
    icon: 'question',
    key: 'ide.chat.help.modeDiscovery',
    defaultValue: 'Discovery — new conversations start here. {{agentName}} asks clarifying questions to nail down requirements before writing any code.',
  ),
  (
    id: 'plan',
    icon: 'search',
    key: 'ide.chat.help.modePlan',
    defaultValue: 'Plan — {{agentName}} researches the codebase and proposes a plan WITHOUT editing files. Toggle with /plan. Best for big or risky changes.',
  ),
  (
    id: 'execute',
    icon: 'pencil',
    key: 'ide.chat.help.modeExecute',
    defaultValue: 'Execute — the default working mode. {{agentName}} writes code, runs tools, and applies changes, then verifies them.',
  ),
];

const List<({String id, String key, String defaultValue})> helpTips = [
  (
    id: 'mention',
    key: 'ide.chat.help.tipMention',
    defaultValue: '• Type @filename to attach a project file as context (or drag & drop any file).',
  ),
  (
    id: 'slash',
    key: 'ide.chat.help.tipSlash',
    defaultValue: '• Type / to browse every command.',
  ),
  (
    id: 'plan',
    key: 'ide.chat.help.tipPlan',
    defaultValue:
        '• Use /plan to have {{agentName}} research before making changes.',
  ),
  (
    id: 'undo',
    key: 'ide.chat.help.tipUndo',
    defaultValue: "• Use /undo to revert the last AI turn's file changes if it goes off track.",
  ),
  (
    id: 'compact',
    key: 'ide.chat.help.tipCompact',
    defaultValue:
        '• Use /compact to compress context when the conversation gets long.',
  ),
  (
    id: 'specific',
    key: 'ide.chat.help.tipSpecific',
    defaultValue: '• Be specific — "Add a login page with email/password and Google OAuth" beats "add auth".',
  ),
];

const ({String key, String defaultValue}) helpShortcuts = (
  key: 'ide.chat.help.shortcuts',
  defaultValue:
      'Press Cmd+/ (Ctrl+/ on Windows/Linux) to view all keyboard shortcuts.',
);

String buildHelpText({
  String agentName = bindingDefaultAgentName,
  String productName = bindingDefaultProductName,
}) {
  final values = {'agentName': agentName, 'productName': productName};
  return [
    t('ide.chat.help.introHeading', defaultValue: '── Getting Started ──'),
    t(helpIntro.key, values: values, defaultValue: helpIntro.defaultValue),
    '',
    t('ide.chat.help.modesHeading', defaultValue: '── Modes ──'),
    for (final mode in helpModes)
      t(mode.key, values: values, defaultValue: mode.defaultValue),
    '',
    t('ide.chat.help.tipsHeading', defaultValue: '── Tips ──'),
    for (final tip in helpTips)
      t(tip.key, values: values, defaultValue: tip.defaultValue),
    '',
    t(helpShortcuts.key, defaultValue: helpShortcuts.defaultValue),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Model modes & catalog helpers (chat-model-mode-utilities.ts, chat-models-utilities.ts)
// ---------------------------------------------------------------------------

enum ModelMode { plan, execute, commit, compact }

({ModelMode mode, String query})? parseModelModeCommand(String input) {
  final match = RegExp(
    r'^\/model\s+--(plan|execute|commit|compact)\b\s*(.*)$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  return (
    mode: ModelMode.values.byName(match.group(1)!.toLowerCase()),
    query: match.group(2)!.trim(),
  );
}

String modeSettingKey(ModelMode mode) => switch (mode) {
  ModelMode.plan => 'planModel',
  ModelMode.execute => 'executeModel',
  ModelMode.commit => 'commitModel',
  ModelMode.compact => 'compactModel',
};

String? resolveModeModel(ChatProjectSettings settings, ModelMode mode) =>
    switch (mode) {
      ModelMode.plan => settings.planModel ?? settings.chatModel,
      ModelMode.execute => settings.executeModel ?? settings.chatModel,
      ModelMode.commit => settings.commitModel,
      ModelMode.compact => settings.compactModel,
    };

String freeTierModeModelId(
  List<AppModelDefinition> models,
  ModelMode mode,
  String fallback, {
  Map<String, String>? serverDefaults,
}) =>
    serverDefaults?[mode.name] ??
    models.where((m) => m.freeTier).firstOrNull?.id ??
    fallback;

bool isModeModelLocked(
  AppModelDefinition? model,
  String modelId,
  ModelMode mode, {
  required bool isFreeTier,
  Map<String, String>? serverDefaults,
}) {
  if (!isFreeTier) return false;
  if (model?.freeTier == true) return false;
  if (serverDefaults?[mode.name] == modelId) return false;
  return true;
}

String effectiveModeModelId(
  ChatProjectSettings settings,
  List<AppModelDefinition> models,
  ModelMode mode, {
  required bool isFreeTier,
  required String fallback,
  Map<String, String>? serverDefaults,
}) {
  final configured = resolveModeModel(settings, mode);
  if (configured == null || configured.isEmpty) {
    return freeTierModeModelId(
      models,
      mode,
      fallback,
      serverDefaults: serverDefaults,
    );
  }
  final model = models.where((m) => m.id == configured).firstOrNull;
  if (isModeModelLocked(
    model,
    configured,
    mode,
    isFreeTier: isFreeTier,
    serverDefaults: serverDefaults,
  )) {
    return freeTierModeModelId(
      models,
      mode,
      fallback,
      serverDefaults: serverDefaults,
    );
  }
  return configured;
}

const Map<String, String> modelRegionFlags = {
  'us': 'US',
  'eu': 'EU',
  'global': 'GLOBAL',
  'asia': 'APAC',
};

List<AppModelDefinition> filterModelsByPickerQuery(
  List<AppModelDefinition> models,
  String query,
) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return models.where((m) => m.selectable).toList();
  return models
      .where(
        (m) =>
            m.selectable &&
            (m.id.toLowerCase().contains(q) ||
                m.label.toLowerCase().contains(q) ||
                m.provider.toLowerCase().contains(q)),
      )
      .toList();
}

AppModelDefinition? resolveModelQuery(
  List<AppModelDefinition> models,
  String query,
) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return null;
  final selectable = models.where((m) => m.selectable).toList();
  return selectable.where((m) => m.id.toLowerCase() == q).firstOrNull ??
      selectable.where((m) => m.label.toLowerCase() == q).firstOrNull ??
      selectable
          .where(
            (m) =>
                m.id.toLowerCase().contains(q) ||
                m.label.toLowerCase().contains(q),
          )
          .firstOrNull;
}

String? resolveRemovedModelFallback(
  List<AppModelDefinition> models,
  String? currentId,
) {
  if (currentId == null || currentId.isEmpty) return null;
  final current = models.where((m) => m.id == currentId).firstOrNull;
  if (current != null && current.selectable) return currentId;
  final superseded = current?.data['supersededBy'] as String?;
  if (superseded != null &&
      superseded.isNotEmpty &&
      models.any((m) => m.id == superseded && m.selectable)) {
    return superseded;
  }
  return models.where((m) => m.selectable).firstOrNull?.id;
}

// ---------------------------------------------------------------------------
// Report utilities (chat-report-utilities.ts)
// ---------------------------------------------------------------------------

class ReportFormState {
  const ReportFormState({
    this.title = '',
    this.description = '',
    this.steps = '',
    this.includeChat = true,
  });

  final String title;
  final String description;
  final String steps;
  final bool includeChat;

  ReportFormState copyWith({
    String? title,
    String? description,
    String? steps,
    bool? includeChat,
  }) => ReportFormState(
    title: title ?? this.title,
    description: description ?? this.description,
    steps: steps ?? this.steps,
    includeChat: includeChat ?? this.includeChat,
  );
}

const ReportFormState emptyReportForm = ReportFormState();

class ReportClientInfo {
  const ReportClientInfo({
    this.appVersion,
    this.userAgent,
    this.platform,
    this.language,
    this.viewport,
    this.screen,
    this.theme,
    this.url,
  });

  final String? appVersion,
      userAgent,
      platform,
      language,
      viewport,
      screen,
      theme,
      url;

  Map<String, String> toJson() => {
    if (appVersion != null && appVersion!.isNotEmpty) 'appVersion': appVersion!,
    if (userAgent != null && userAgent!.isNotEmpty) 'userAgent': userAgent!,
    if (platform != null && platform!.isNotEmpty) 'platform': platform!,
    if (language != null && language!.isNotEmpty) 'language': language!,
    if (viewport != null && viewport!.isNotEmpty) 'viewport': viewport!,
    if (screen != null && screen!.isNotEmpty) 'screen': screen!,
    if (theme != null && theme!.isNotEmpty) 'theme': theme!,
    if (url != null && url!.isNotEmpty) 'url': url!,
  };
}

class ReportResult {
  const ReportResult({required this.ok, this.url, this.id});
  final bool ok;
  final String? url;
  final String? id;
}

({String title})? parseReportCommand(String input) {
  final match = RegExp(
    r'^\/(?:report|bug)(?:\s+(.*))?$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  return (title: (match.group(1) ?? '').trim());
}

ReportClientInfo collectClientInfo({
  String? appVersion,
  String? theme,
  String? platform,
  String? language,
  String? viewport,
}) => ReportClientInfo(
  appVersion: appVersion,
  theme: theme,
  platform: platform,
  language: language,
  viewport: viewport,
);

Map<String, Object?> buildReportPayload(
  ReportFormState form, {
  ReportClientInfo? clientInfo,
}) {
  final steps = form.steps.trim();
  final info = clientInfo?.toJson();
  return {
    'title': form.title.trim(),
    'description': form.description.trim(),
    'includeChat': form.includeChat,
    if (steps.isNotEmpty) 'steps': steps,
    if (info != null && info.isNotEmpty) 'clientInfo': info,
  };
}

bool isReportFormValid(ReportFormState form) =>
    form.title.trim().isNotEmpty && form.description.trim().isNotEmpty;

({String key, String defaultValue}) formatReportConfirmation(
  ReportResult result,
) {
  if (!result.ok) {
    return (
      key: 'ide.chat.report.failed',
      defaultValue: 'Could not submit your report. Please try again.',
    );
  }
  if (result.url != null && result.url!.isNotEmpty) {
    return (
      key: 'ide.chat.report.submittedWithLink',
      defaultValue:
          'Thanks! Your report was submitted — track it on the linked issue.',
    );
  }
  return (
    key: 'ide.chat.report.submitted',
    defaultValue:
        "Thanks! Your report was submitted to {{productName}}'s team.",
  );
}

// ---------------------------------------------------------------------------
// Scripts utilities (chat-scripts-utilities.ts)
// ---------------------------------------------------------------------------

class ScriptParam {
  const ScriptParam({
    required this.name,
    required this.type,
    required this.description,
    required this.required,
    this.options,
    this.defaultValue,
  });

  final String name;
  final String type;
  final String description;
  final bool required;
  final List<String>? options;
  final String? defaultValue;
}

class ScriptInfo {
  const ScriptInfo({
    required this.name,
    required this.description,
    required this.createdAt,
    this.params = const [],
    this.builtin = false,
  });

  final String name;
  final String description;
  final String createdAt;
  final List<ScriptParam> params;
  final bool builtin;
}

class ScriptRunResult {
  const ScriptRunResult({
    required this.stdout,
    required this.stderr,
    required this.exitCode,
  });

  final String stdout;
  final String stderr;
  final int exitCode;
}

String normalizeScriptName(String raw) => raw
    .trim()
    .replaceFirst(RegExp(r'\.sh$', caseSensitive: false), '')
    .toLowerCase()
    .replaceAll(RegExp(r'[^a-z0-9_-]+'), '-')
    .replaceAll(RegExp(r'-+'), '-')
    .replaceAll(RegExp(r'^-+|-+$'), '');

({String query})? parseScriptsCommand(String input) {
  final match = RegExp(
    r'^\/scripts(?:\s+(.*))?$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  return (query: (match.group(1) ?? '').trim());
}

Map<String, String> parseFlagArgs(String rest) {
  final params = <String, String>{};
  final re = RegExp(
    r'--([a-zA-Z_][a-zA-Z0-9_]*)(?:=(\S+)|\s+"([^"]*)"|\s+(?!--)(\S+))?',
  );
  for (final m in re.allMatches(rest)) {
    params[m.group(1)!] = m.group(2) ?? m.group(3) ?? m.group(4) ?? '';
  }
  return params;
}

({String name, Map<String, String> params})? parseRunCommand(String input) {
  final match = RegExp(
    r'^\/run(?:\s+(.*))?$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  final rest = (match.group(1) ?? '').trim();
  if (rest.isEmpty) return (name: '', params: const {});
  final space = rest.indexOf(RegExp(r'\s'));
  if (space < 0) return (name: rest, params: const {});
  return (
    name: rest.substring(0, space),
    params: parseFlagArgs(rest.substring(space + 1)),
  );
}

List<ScriptParam> missingRequiredParams(
  ScriptInfo script,
  Map<String, String> values,
) => script.params
    .where((p) => p.required && (values[p.name]?.trim().isEmpty ?? true))
    .toList();

ScriptInfo? findScriptByName(List<ScriptInfo> scripts, String rawName) {
  final normalized = normalizeScriptName(rawName);
  if (normalized.isEmpty) return null;
  return scripts
      .where((s) => normalizeScriptName(s.name) == normalized)
      .firstOrNull;
}

List<ScriptInfo> filterScripts(List<ScriptInfo> scripts, String query) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return scripts;
  return scripts
      .where(
        (s) =>
            s.name.toLowerCase().contains(q) ||
            s.description.toLowerCase().contains(q),
      )
      .toList();
}

String formatRunOutput(ScriptRunResult result) => [
  if (result.stdout.trim().isNotEmpty) result.stdout.trimRight(),
  if (result.stderr.trim().isNotEmpty) result.stderr.trimRight(),
].join('\n');

bool runSucceeded(ScriptRunResult result) => result.exitCode == 0;

Map<String, String> buildSaveScriptPayload({
  required String name,
  required String description,
  required String body,
}) => {
  'name': normalizeScriptName(name),
  'description': description.trim(),
  'body': body,
};

bool isSaveScriptValid({required String name, required String body}) =>
    normalizeScriptName(name).isNotEmpty && body.trim().isNotEmpty;

// ---------------------------------------------------------------------------
// Share utilities (chat-share-utilities.ts)
// ---------------------------------------------------------------------------

enum ShareRole { viewer, commenter, editor, owner }

const List<ShareRole> shareRoles = ShareRole.values;
const ShareRole defaultShareRole = ShareRole.viewer;

const Map<ShareRole, String> shareRoleLabels = {
  ShareRole.viewer: 'Viewer — view only',
  ShareRole.commenter: 'Commenter — view & comment',
  ShareRole.editor: 'Editor — view & edit',
  ShareRole.owner: 'Owner — full access',
};

class ShareLinkResult {
  const ShareLinkResult({
    required this.slug,
    required this.role,
    this.id,
    this.url,
    this.expiresAt,
    this.revokedAt,
    this.createdAt,
  });

  final String? id;
  final String slug;
  final ShareRole role;
  final String? url;
  final String? expiresAt;
  final String? revokedAt;
  final String? createdAt;
}

sealed class ShareCommand {
  const ShareCommand();
}

final class ShareCreateCommand extends ShareCommand {
  const ShareCreateCommand(this.role);
  final ShareRole role;
}

final class ShareInvalidCommand extends ShareCommand {
  const ShareInvalidCommand(this.arg);
  final String arg;
}

bool isShareRole(String value) =>
    ShareRole.values.any((r) => r.name == value.toLowerCase());

ShareCommand? parseShareCommand(String input) {
  final match = RegExp(
    r'^\/share(?:\s+(.*))?$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  final arg = (match.group(1) ?? '').trim();
  if (arg.isEmpty) return const ShareCreateCommand(defaultShareRole);
  final lower = arg.toLowerCase();
  if (isShareRole(lower)) {
    return ShareCreateCommand(ShareRole.values.byName(lower));
  }
  return ShareInvalidCommand(arg);
}

Map<String, String> buildSharePayload([ShareRole role = defaultShareRole]) => {
  'role': role.name,
};

String buildShareUrl(ShareLinkResult result, String origin) {
  if (result.url != null && result.url!.isNotEmpty) return result.url!;
  final cleanOrigin = origin.replaceFirst(RegExp(r'/+$'), '');
  return '$cleanOrigin/share/${result.slug}';
}

String shareRoleLabel(ShareRole role) =>
    t('ide.chat.share.role.${role.name}', defaultValue: shareRoleLabels[role]!);

String shareGrantsText(ShareRole role) => t(
  'ide.chat.share.grants.${role.name}',
  values: {'role': role.name},
  defaultValue: 'Anyone with this link can act as {{role}}.',
);

String shareSubheading(ShareRole role) => t(
  'ide.chat.share.subheading.${role.name}',
  values: {'role': role.name},
  defaultValue:
      'Create a public link. Anyone with the link can act as {{role}}.',
);

// ---------------------------------------------------------------------------
// Skills utilities (chat-skills-utilities.ts)
// ---------------------------------------------------------------------------

class SkillInfo {
  const SkillInfo({
    required this.path,
    required this.name,
    required this.description,
  });

  final String path;
  final String name;
  final String description;
}

const Set<String> _reservedSkillDirs = {'patterns', 'examples'};

String toRelativePath(String path) => path
    .replaceFirst(RegExp(r'^\/workspace\/'), '')
    .replaceFirst(RegExp(r'^\/+'), '');

bool isSkillFile(String path) {
  final rel = toRelativePath(path);
  final match = RegExp(
    r'(?:^|\/)\.agents\/skills\/([^\/]+)\/SKILL\.md$',
    caseSensitive: false,
  ).firstMatch(rel);
  if (match == null) return false;
  return !_reservedSkillDirs.contains(match.group(1)!.toLowerCase());
}

String deriveSkillNameFromPath(String path) {
  final segments = toRelativePath(path)
      .split('/')
      .where((s) => s.isNotEmpty)
      .toList();
  if (segments.isEmpty) return path;
  final base = segments.last.replaceFirst(
    RegExp(r'\.md$', caseSensitive: false),
    '',
  );
  if (RegExp(r'^(skill|index|readme)$', caseSensitive: false).hasMatch(base) &&
      segments.length >= 2) {
    return segments[segments.length - 2];
  }
  return base;
}

String slugifySkillName(String name) {
  final slug = name
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9]+'), '-')
      .replaceAll(RegExp(r'^-+|-+$'), '');
  return slug.isEmpty ? 'new-skill' : slug;
}

String newSkillPath(String name) =>
    '.agents/skills/${slugifySkillName(name)}/SKILL.md';

String buildNewSkillTemplate(String name) {
  final display = name.trim().isNotEmpty ? name.trim() : slugifySkillName(name);
  return '---\nname: $display\ndescription: Describe when and how to use this skill.\n---\n\n# $display\n\nInstructions go here.\n';
}

SkillInfo parseSkillMeta(String path, String content) {
  String? name;
  String? description;
  var body = content;
  final fm = RegExp(r'^---\r?\n([\s\S]*?)\r?\n---\r?\n?').firstMatch(content);
  if (fm != null) {
    final yaml = fm.group(1)!;
    name = RegExp(r'^name:\s*(.+)$', multiLine: true)
        .firstMatch(yaml)
        ?.group(1)
        ?.trim()
        .replaceAll(RegExp(r'''^["']|["']$'''), '');
    description = RegExp(r'^description:\s*(.+)$', multiLine: true)
        .firstMatch(yaml)
        ?.group(1)
        ?.trim()
        .replaceAll(RegExp(r'''^["']|["']$'''), '');
    body = content.substring(fm.end);
  }
  name ??= RegExp(
    r'^#\s+(.+)$',
    multiLine: true,
  ).firstMatch(body)?.group(1)?.trim();
  description ??= body
      .split('\n')
      .map((l) => l.trim())
      .where((l) => l.isNotEmpty && !l.startsWith('#'))
      .firstOrNull;
  return SkillInfo(
    path: toRelativePath(path),
    name: (name != null && name.isNotEmpty)
        ? name
        : deriveSkillNameFromPath(path),
    description: description ?? '',
  );
}

List<SkillInfo> filterSkills(List<SkillInfo> skills, String query) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return skills;
  return skills
      .where(
        (s) =>
            s.name.toLowerCase().contains(q) ||
            s.description.toLowerCase().contains(q) ||
            s.path.toLowerCase().contains(q),
      )
      .toList();
}

Future<List<SkillInfo>> loadProjectSkills({
  required Future<List<String>> Function() listFiles,
  required Future<String> Function(String path) readFile,
}) async {
  final files = (await listFiles()).where(isSkillFile).toList();
  final skills = <SkillInfo>[];
  for (final path in files) {
    try {
      final content = await readFile(path);
      skills.add(parseSkillMeta(path, content));
    } catch (_) {
      skills.add(
        SkillInfo(
          path: toRelativePath(path),
          name: deriveSkillNameFromPath(path),
          description: '',
        ),
      );
    }
  }
  return skills;
}

String recentUserText(List<ChatMessage> messages, {int limit = 3}) => messages
    .where((m) => m.role == 'user')
    .toList()
    .reversed
    .take(limit)
    .map((m) => m.content)
    .join(' ');

List<SkillInfo> suggestRelevantSkills(
  List<SkillInfo> skills,
  String contextText, {
  Set<String> alreadyLoadedPaths = const {},
}) {
  final tokens = RegExp(r'[a-z0-9]{3,}')
      .allMatches(contextText.toLowerCase())
      .map((m) => m[0]!)
      .toSet();
  if (tokens.isEmpty) return const [];
  final scored = <({SkillInfo skill, int score})>[];
  for (final skill in skills) {
    if (alreadyLoadedPaths.contains(skill.path)) continue;
    final haystack = '${skill.name} ${skill.description}'.toLowerCase();
    var hits = 0;
    for (final token in tokens) {
      if (haystack.contains(token)) hits++;
    }
    if (hits > 0) scored.add((skill: skill, score: hits));
  }
  scored.sort((a, b) => b.score.compareTo(a.score));
  return scored.map((e) => e.skill).toList();
}

SkillInfo? pickRelevantSkill(
  List<SkillInfo> skills,
  String contextText, {
  Set<String> alreadyLoadedPaths = const {},
}) => suggestRelevantSkills(
  skills,
  contextText,
  alreadyLoadedPaths: alreadyLoadedPaths,
).firstOrNull;

// ---------------------------------------------------------------------------
// Stream & auto-fix utilities (chat-stream-utilities.ts)
// ---------------------------------------------------------------------------

int toolInputChars(AiJson toolCall) {
  final streamed = toolCall['streamInputChars'];
  if (streamed is int && streamed > 0) return streamed;
  final input = toolCall['input'];
  return input == null ? 0 : input.toString().length;
}

int estimateStreamTokens(String text) => (text.length / 4).ceil();

int estimateTurnTokens(ChatMessage message) {
  var chars = message.content.length;
  for (final tc in message.toolCalls) {
    chars += toolInputChars(tc);
  }
  for (final block in message.blocks) {
    final c = block['content'];
    if (c is String) chars += c.length;
  }
  return (chars / 4).ceil();
}

class AutoFixCountdownState {
  const AutoFixCountdownState({this.seconds, this.pending = false});
  final int? seconds;
  final bool pending;
}

const AutoFixCountdownState autoFixIdle = AutoFixCountdownState();

AutoFixCountdownState autoFixCountdownReducer(
  AutoFixCountdownState state,
  String action, {
  int initialSeconds = 3,
}) => switch (action) {
  'start' => AutoFixCountdownState(seconds: initialSeconds, pending: true),
  'tick' =>
    state.seconds == null || state.seconds! <= 0
        ? state
        : AutoFixCountdownState(seconds: state.seconds! - 1, pending: true),
  'cancel' || 'done' => autoFixIdle,
  _ => state,
};

// ---------------------------------------------------------------------------
// Timeline & timestamp utilities (chat-timeline-utilities.ts, chat-timestamps-utilities.ts)
// ---------------------------------------------------------------------------

bool cardCoveredByLimit(ChatEventCard card, String? activeLimitType) =>
    activeLimitType != null &&
    activeLimitType.isNotEmpty &&
    card.coversLimitType == activeLimitType;

Set<String> persistedCommitHashes(List<ChatMessage> messages) => {
  for (final m in messages)
    if (m.metadata['commitRecord'] is Map &&
        (m.metadata['commitRecord'] as Map)['hash'] is String)
      (m.metadata['commitRecord'] as Map)['hash'] as String,
};

bool commitCardVisible(String hash, Set<String> persistedHashes) =>
    !persistedHashes.contains(hash);

const String chatTimestampsStorageKey = 'mol_chat_show_timestamps';

bool parseChatTimestampsVisible(String? raw) => raw == 'true';

class ChatTimestampSlot {
  const ChatTimestampSlot({
    required this.id,
    required this.timestamp,
    this.alwaysShown = false,
  });

  final String id;
  final int timestamp;
  final bool alwaysShown;
}

enum TimestampsCommandAction { toggle, on, off, invalid }

TimestampsCommandAction? parseTimestampsCommand(String input) {
  final match = RegExp(
    r'^\/timestamps(?:\s+(.*))?$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  final arg = (match.group(1) ?? '').trim().toLowerCase();
  if (arg.isEmpty) return TimestampsCommandAction.toggle;
  if (arg == 'on' || arg == 'show') return TimestampsCommandAction.on;
  if (arg == 'off' || arg == 'hide') return TimestampsCommandAction.off;
  return TimestampsCommandAction.invalid;
}

String formatChatRelativeTime(int ms, int nowMs, {String locale = 'en'}) {
  final effectiveNow = nowMs >= ms ? nowMs : ms;
  final elapsed = effectiveNow - ms;
  const minute = 60000;
  const hour = 60 * minute;
  if (elapsed < minute) return 'now';
  if (elapsed < hour) {
    final mins = elapsed ~/ minute;
    return mins == 1 ? '1 minute ago' : '$mins minutes ago';
  }
  final then = DateTime.fromMillisecondsSinceEpoch(ms);
  final current = DateTime.fromMillisecondsSinceEpoch(effectiveNow);
  final hour12 = then.hour % 12 == 0 ? 12 : then.hour % 12;
  final amPm = then.hour < 12 ? 'AM' : 'PM';
  final minStr = then.minute.toString().padLeft(2, '0');
  final clock = '$hour12:$minStr $amPm';
  if (then.year == current.year &&
      then.month == current.month &&
      then.day == current.day) {
    return clock;
  }
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  final datePart = '${months[then.month - 1]} ${then.day}';
  return then.year == current.year
      ? '$datePart, $clock'
      : '$datePart, ${then.year}, $clock';
}

String formatChatFullTime(int ms) {
  final dt = DateTime.fromMillisecondsSinceEpoch(ms);
  final hour12 = dt.hour % 12 == 0 ? 12 : dt.hour % 12;
  final amPm = dt.hour < 12 ? 'AM' : 'PM';
  final minStr = dt.minute.toString().padLeft(2, '0');
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  return '${months[dt.month - 1]} ${dt.day}, ${dt.year}, $hour12:$minStr $amPm';
}

Set<String> planChatTimestamps(
  List<ChatTimestampSlot?> slots, {
  required bool visible,
  required int nowMs,
  String locale = 'en',
}) {
  final shown = <String>{};
  String? lastLabel;
  for (final slot in slots) {
    if (slot == null || !(visible || slot.alwaysShown)) continue;
    final effectiveNow = math.max(nowMs, slot.timestamp);
    final label = formatChatRelativeTime(
      slot.timestamp,
      effectiveNow,
      locale: locale,
    );
    if (label.isEmpty || label == lastLabel) continue;
    shown.add(slot.id);
    lastLabel = label;
  }
  return shown;
}

// ---------------------------------------------------------------------------
// Tips utilities (chat-tips-utilities.ts)
// ---------------------------------------------------------------------------

class TipDef {
  const TipDef(this.id, this.text);
  final String id;
  final String text;
}

const TipDef entryTip = TipDef(
  'getStarted',
  'Tip: type / to see every command, or @ a filename to give {{agentName}} a file to work from.',
);

const List<TipDef> chatTips = [
  TipDef(
    'mention',
    'Tip: type @filename to attach a project file as context — {{agentName}} reads it directly.',
  ),
  TipDef(
    'slash',
    'Tip: type / to browse every command (commit, model, and more).',
  ),
  TipDef(
    'plan',
    'Tip: use /plan to have {{agentName}} research and propose a plan before it edits any files.',
  ),
  TipDef(
    'undo',
    "Tip: use /undo to instantly revert the last AI turn's file changes if it went the wrong way.",
  ),
  TipDef(
    'compact',
    'Tip: long conversation? /compact compresses the context so you keep room to work.',
  ),
  TipDef(
    'commit',
    'Tip: use /commit to save your changes as a git commit you can always return to.',
  ),
  TipDef(
    'report',
    'Tip: something off? /report sends a bug or feedback to the team with your recent chat attached.',
  ),
];

const TipDef viewerTip = TipDef(
  'viewerTeamOnly',
  'View-only access — read along and /teamsay (or just /t) the team. This gold icon marks team-only messages ({{agentName}} ignores them).',
);

String tipText(TipDef tip, {String agentName = bindingDefaultAgentName}) => t(
  'ide.chat.tip.${tip.id}',
  values: {'agentName': agentName},
  defaultValue: tip.text,
);

const int tipIdleMs = 45000;
const int tipMinMessages = 2;
const int tipCooldownMs = 150000;
const double tipIdleProbability = 0.7;

typedef IdleTipState = ({
  int messageCount,
  int msSinceLastActivity,
  num msSinceLastTip,
});

bool shouldShowIdleTip(IdleTipState state, double rand) =>
    state.messageCount >= tipMinMessages &&
    state.msSinceLastActivity >= tipIdleMs &&
    state.msSinceLastTip >= tipCooldownMs &&
    rand < tipIdleProbability;

TipDef pickIdleTip(List<String> shownIds, double rand) {
  final fresh = chatTips.where((tip) => !shownIds.contains(tip.id)).toList();
  final pool = fresh.isNotEmpty ? fresh : chatTips;
  final safe = rand.isFinite ? rand.clamp(0.0, 0.999999) : 0.0;
  return pool[(safe * pool.length).floor()];
}

TipDef selectTip(int index) =>
    chatTips[(index > 0 ? index : 0) % chatTips.length];

// ---------------------------------------------------------------------------
// Undo utilities (chat-undo-utilities.ts)
// ---------------------------------------------------------------------------

typedef UndoTargets = ({
  Map<String, String> fileOriginals,
  List<String> tcIdsToUndo,
});

Set<String> initialUndoneToolCallIds(List<ChatMessage> messages) => {
  for (final msg in messages)
    for (final tc in msg.toolCalls)
      if (tc['isUndone'] == true && tc['id'] is String) tc['id'] as String,
};

UndoTargets collectUndoTargets(
  List<ChatMessage> messages,
  Set<String> undoneTcIds,
) {
  ChatMessage? lastTurn;
  for (final m in messages.reversed) {
    if (m.role == 'assistant' &&
        m.toolCalls.any(
          (tc) =>
              (tc['name'] == 'write_file' || tc['name'] == 'edit_file') &&
              tc['fileDiff'] is Map &&
              !undoneTcIds.contains(tc['id']),
        )) {
      lastTurn = m;
      break;
    }
  }
  final fileOriginals = <String, String>{};
  final tcIdsToUndo = <String>[];
  if (lastTurn != null) {
    for (final tc in lastTurn.toolCalls) {
      if ((tc['name'] == 'write_file' || tc['name'] == 'edit_file') &&
          tc['fileDiff'] is Map &&
          !undoneTcIds.contains(tc['id'])) {
        final input = tc['input'];
        final path = input is Map ? input['path'] as String? : null;
        final original = (tc['fileDiff'] as Map)['original'] as String?;
        if (path != null &&
            original != null &&
            !fileOriginals.containsKey(path)) {
          fileOriginals[path] = original;
        }
        if (tc['id'] is String) tcIdsToUndo.add(tc['id'] as String);
      }
    }
  }
  return (fileOriginals: fileOriginals, tcIdsToUndo: tcIdsToUndo);
}

// ---------------------------------------------------------------------------
// Context usage utilities (context-usage-utilities.ts)
// ---------------------------------------------------------------------------

enum ContextCategoryId {
  system,
  summary,
  toolDefinitions,
  serverTools,
  userText,
  assistantText,
  reasoning,
  toolCalls,
  toolResults,
  images,
  attachments,
  structuralOverhead,
}

class ContextUsageSample {
  const ContextUsageSample({
    this.requestId,
    this.at,
    required this.inputTokens,
    required this.contextWindow,
    this.actualInputTokens,
    this.categories = const {},
  });

  final String? requestId;
  final String? at;
  final int inputTokens;
  final int contextWindow;
  final int? actualInputTokens;
  final Map<ContextCategoryId, int> categories;

  double get utilization =>
      contextWindow > 0 ? (inputTokens / contextWindow).clamp(0.0, 1.0) : 0.0;
}

String contextCategoryLabel(ContextCategoryId id) => switch (id) {
  ContextCategoryId.system => t(
    'ide.chat.context.category.system',
    defaultValue: 'System instructions',
  ),
  ContextCategoryId.summary => t(
    'ide.chat.context.category.summary',
    defaultValue: 'Previous summary',
  ),
  ContextCategoryId.toolDefinitions => t(
    'ide.chat.context.category.toolDefinitions',
    defaultValue: 'Tool definitions',
  ),
  ContextCategoryId.serverTools => t(
    'ide.chat.context.category.serverTools',
    defaultValue: 'Provider tools',
  ),
  ContextCategoryId.userText => t(
    'ide.chat.context.category.userText',
    defaultValue: 'User messages',
  ),
  ContextCategoryId.assistantText => t(
    'ide.chat.context.category.assistantText',
    defaultValue: 'Assistant messages',
  ),
  ContextCategoryId.reasoning => t(
    'ide.chat.context.category.reasoning',
    defaultValue: 'Reasoning',
  ),
  ContextCategoryId.toolCalls => t(
    'ide.chat.context.category.toolCalls',
    defaultValue: 'Tool arguments',
  ),
  ContextCategoryId.toolResults => t(
    'ide.chat.context.category.toolResults',
    defaultValue: 'Tool results',
  ),
  ContextCategoryId.images => t(
    'ide.chat.context.category.images',
    defaultValue: 'Images',
  ),
  ContextCategoryId.attachments => t(
    'ide.chat.context.category.attachments',
    defaultValue: 'Attachments',
  ),
  ContextCategoryId.structuralOverhead => t(
    'ide.chat.context.category.structuralOverhead',
    defaultValue: 'Request structure',
  ),
};

const int _contextHistoryLimit = 128;

List<ContextUsageSample> mergeContextHistory(
  List<ContextUsageSample> history,
  List<ContextUsageSample> incoming,
) {
  final samples = <String, ContextUsageSample>{};
  for (final usage in [...history, ...incoming]) {
    final key = usage.requestId ?? usage.at;
    if (key == null || key.isEmpty) continue;
    final previous = samples[key];
    if (previous?.actualInputTokens != null &&
        usage.actualInputTokens == null) {
      continue;
    }
    samples[key] = usage;
  }
  final result = samples.values.toList()
    ..sort((a, b) => (a.at ?? '').compareTo(b.at ?? ''));
  if (result.length > _contextHistoryLimit) {
    return [
      result.first,
      ...result.sublist(result.length - (_contextHistoryLimit - 1)),
    ];
  }
  return result;
}

// ---------------------------------------------------------------------------
// User avatar utilities (user-avatar-utilities.ts)
// ---------------------------------------------------------------------------

const int maxAvatarSrcLength = 262144;
final _dataImageRe = RegExp(
  r'^data:image\/(?:png|jpe?g|gif|webp|svg\+xml|avif);',
  caseSensitive: false,
);
final _httpUrlRe = RegExp(r'^https?:\/\/', caseSensitive: false);

String? resolveUserAvatar(String? avatar) {
  if (avatar == null) return null;
  final src = avatar.trim();
  if (src.isEmpty || src.length > maxAvatarSrcLength) return null;
  if (!_dataImageRe.hasMatch(src) && !_httpUrlRe.hasMatch(src)) return null;
  return src;
}

bool hasRenderableAvatar(String? avatar) => resolveUserAvatar(avatar) != null;

// ---------------------------------------------------------------------------
// Tool-call utilities (tool-call-utilities.ts)
// ---------------------------------------------------------------------------

String? toolStr(Object? value) {
  if (value is String) return value;
  if (value is num || value is bool) return value.toString();
  return null;
}

num? toolNum(Object? value) {
  if (value is num) return value.isFinite ? value : null;
  if (value is String && value.trim().isNotEmpty) {
    final parsed = num.tryParse(value);
    return parsed != null && parsed.isFinite ? parsed : null;
  }
  return null;
}

String pathBasename(String? path) {
  if (path == null || path.isEmpty) return '';
  return path.split('/').last;
}

String? moleculeDocPath(String? packageName) {
  if (packageName == null) return null;
  final bare = packageName.trim().replaceFirst(RegExp(r'^@molecule/'), '');
  if (!RegExp(r'^[a-z0-9-]+$').hasMatch(bare)) return null;
  return '/workspace/node_modules/@molecule/$bare/README.md';
}

List<String> readFilePaths(Object? input) {
  if (input is! Map) return const [];
  final paths = input['paths'];
  if (paths is List) {
    return paths.whereType<String>().where((p) => p.isNotEmpty).toList();
  }
  final one = toolStr(input['path']);
  return one != null && one.isNotEmpty ? [one] : const [];
}

List<({String name, String path})> readFileLabelEntries(Object? input) => [
  for (final path in readFilePaths(input))
    if (pathBasename(path) case final name when name.isNotEmpty)
      (name: name, path: path),
];

String toolLabel(String name, Object? input) {
  final inp = input is Map ? input : const <String, Object?>{};
  final path = toolStr(inp['path']);
  return switch (name) {
    'read_file' => () {
      final entries = readFileLabelEntries(inp);
      if (entries.isEmpty) return 'Read file';
      final shown = entries.take(3).map((e) => '`${e.name}`').join(', ');
      final extra = entries.length > 3 ? ' +${entries.length - 3}' : '';
      return 'Read $shown$extra';
    }(),
    'write_file' => 'Write `${pathBasename(path)}`',
    'edit_file' => 'Edit `${pathBasename(path)}`',
    'delete_file' => 'Delete `${pathBasename(path)}`',
    'exec_command' => 'Run `${toolStr(inp['command']) ?? ''}`',
    'search_files' => 'Search `${toolStr(inp['query']) ?? ''}`',
    'list_files' || 'find_files' => 'List files',
    _ => name,
  };
}

bool isSkippedByUser(Object? output) =>
    output is Map && output['status'] == 'skipped_by_user';

bool isInterruptedByRestart(Object? output) =>
    output is Map && output['status'] == 'interrupted_by_restart';

({int added, int removed}) fileDiffStats(String original, String modified) {
  final oldLines = original.isEmpty ? const <String>[] : original.split('\n');
  final newLines = modified.isEmpty ? const <String>[] : modified.split('\n');
  final oldSet = oldLines.toSet();
  final newSet = newLines.toSet();
  final added = newLines.where((l) => !oldSet.contains(l)).length;
  final removed = oldLines.where((l) => !newSet.contains(l)).length;
  return (added: added, removed: removed);
}

String? extractFilePath(Object? input) =>
    input is Map ? toolStr(input['path']) : null;

// ---------------------------------------------------------------------------
// Tests card & tests bar utilities (tests-card-utilities.ts, tests-bar-utilities.ts)
// ---------------------------------------------------------------------------

enum TestKind { e2e, unit }

enum TestStatus { passed, failed, skipped }

enum TestRunOutcome { passed, failed, cancelled, skippedByUser, error }

enum TestRunSource { user, agent, platform, otherTab }

class TestItem {
  const TestItem({
    required this.id,
    required this.file,
    required this.kind,
    this.title,
    this.workspace = '.',
    this.workspaceLabel,
  });

  final String id;
  final String file;
  final TestKind kind;
  final String? title;
  final String workspace;
  final String? workspaceLabel;
}

class TestCaseRef {
  const TestCaseRef({required this.title, this.describe});
  final String title;
  final String? describe;
}

class TestCaseProgress {
  const TestCaseProgress({
    this.current,
    this.passed = 0,
    this.failed = 0,
    this.skipped = 0,
  });

  final TestCaseRef? current;
  final int passed;
  final int failed;
  final int skipped;
}

class TestGroup {
  const TestGroup({
    required this.kind,
    required this.workspace,
    required this.label,
    required this.items,
  });

  final TestKind kind;
  final String workspace;
  final String? label;
  final List<TestItem> items;
}

class TestResultEntry {
  const TestResultEntry({
    required this.status,
    this.durationMs,
    this.passed = 0,
    this.failed = 0,
    this.skipped = 0,
    this.output,
  });

  final TestStatus status;
  final int? durationMs;
  final int passed;
  final int failed;
  final int skipped;
  final String? output;
}

const int maxOutputLines = 400;

class TestsRunState {
  const TestsRunState({
    this.runId,
    this.running = false,
    this.queued = const [],
    this.currentId,
    this.output = const [],
    this.results = const {},
    this.cases = const {},
    this.skipPending = false,
    this.skipUnavailable = false,
    this.outcome,
    this.error,
    this.startedAt,
    this.durationMs,
    this.external = false,
    this.source,
  });

  final String? runId;
  final bool running;
  final List<String> queued;
  final String? currentId;
  final List<String> output;
  final Map<String, TestResultEntry> results;
  final Map<String, TestCaseProgress> cases;
  final bool skipPending;
  final bool skipUnavailable;
  final TestRunOutcome? outcome;
  final String? error;
  final int? startedAt;
  final int? durationMs;
  final bool external;
  final TestRunSource? source;

  TestsRunState copyWith({
    String? runId,
    bool? running,
    List<String>? queued,
    String? currentId,
    bool clearCurrentId = false,
    List<String>? output,
    Map<String, TestResultEntry>? results,
    Map<String, TestCaseProgress>? cases,
    bool? skipPending,
    bool? skipUnavailable,
    TestRunOutcome? outcome,
    bool clearOutcome = false,
    String? error,
    bool clearError = false,
    int? startedAt,
    int? durationMs,
    bool? external,
    TestRunSource? source,
  }) => TestsRunState(
    runId: runId ?? this.runId,
    running: running ?? this.running,
    queued: queued ?? this.queued,
    currentId: clearCurrentId ? null : (currentId ?? this.currentId),
    output: output ?? this.output,
    results: results ?? this.results,
    cases: cases ?? this.cases,
    skipPending: skipPending ?? this.skipPending,
    skipUnavailable: skipUnavailable ?? this.skipUnavailable,
    outcome: clearOutcome ? null : (outcome ?? this.outcome),
    error: clearError ? null : (error ?? this.error),
    startedAt: startedAt ?? this.startedAt,
    durationMs: durationMs ?? this.durationMs,
    external: external ?? this.external,
    source: source ?? this.source,
  );
}

const TestsRunState emptyTestsRunState = TestsRunState();

sealed class TestRunEvent {
  const TestRunEvent();
}

final class TestRunStartEvent extends TestRunEvent {
  const TestRunStartEvent({
    required this.runId,
    required this.queued,
    this.external = false,
    this.source,
  });
  final String runId;
  final List<String> queued;
  final bool external;
  final TestRunSource? source;
}

final class TestRunFileStartEvent extends TestRunEvent {
  const TestRunFileStartEvent(this.id);
  final String id;
}

final class TestRunCaseEvent extends TestRunEvent {
  const TestRunCaseEvent(this.id, this.testCase, {this.status});
  final String id;
  final TestCaseRef testCase;
  final TestStatus? status;
}

final class TestRunOutputEvent extends TestRunEvent {
  const TestRunOutputEvent(this.line);
  final String line;
}

final class TestRunResultEvent extends TestRunEvent {
  const TestRunResultEvent(this.id, this.entry);
  final String id;
  final TestResultEntry entry;
}

final class TestRunDoneEvent extends TestRunEvent {
  const TestRunDoneEvent({required this.outcome, this.durationMs, this.error});
  final TestRunOutcome outcome;
  final int? durationMs;
  final String? error;
}

List<TestGroup> groupTests(List<TestItem> items) {
  final map = <String, List<TestItem>>{};
  for (final item in items) {
    final key = '${item.kind.name}::${item.workspace}';
    (map[key] ??= []).add(item);
  }
  final groups = <TestGroup>[
    for (final list in map.values)
      TestGroup(
        kind: list.first.kind,
        workspace: list.first.workspace,
        label:
            list.first.workspaceLabel ??
            (list.first.workspace == '.' ? null : list.first.workspace),
        items: list,
      ),
  ];
  groups.sort((a, b) {
    final byKind = a.kind.index.compareTo(b.kind.index);
    if (byKind != 0) return byKind;
    if (a.workspace == b.workspace) return 0;
    if (a.workspace == '.') return 1;
    if (b.workspace == '.') return -1;
    return a.workspace.compareTo(b.workspace);
  });
  return groups;
}

({int e2e, int unit}) countTestsByKind(List<TestItem> items) => (
  e2e: items.where((i) => i.kind == TestKind.e2e).length,
  unit: items.where((i) => i.kind == TestKind.unit).length,
);

TestsRunState applyTestRunEvent(TestsRunState state, TestRunEvent event) =>
    switch (event) {
      TestRunStartEvent(
        :final runId,
        :final queued,
        :final external,
        :final source,
      ) =>
        state.copyWith(
          runId: runId,
          running: true,
          queued: List.unmodifiable(queued),
          currentId: queued.firstOrNull,
          output: const [],
          cases: const {},
          skipPending: false,
          skipUnavailable: false,
          clearOutcome: true,
          clearError: true,
          startedAt: DateTime.now().millisecondsSinceEpoch,
          external: external,
          source: source,
        ),
      TestRunFileStartEvent(:final id) => state.copyWith(
        currentId: id,
        skipPending: false,
      ),
      TestRunCaseEvent(:final id, :final testCase, :final status) => () {
        final prev = state.cases[id] ?? const TestCaseProgress();
        final next = TestCaseProgress(
          current: status == null ? testCase : null,
          passed: prev.passed + (status == TestStatus.passed ? 1 : 0),
          failed: prev.failed + (status == TestStatus.failed ? 1 : 0),
          skipped: prev.skipped + (status == TestStatus.skipped ? 1 : 0),
        );
        return state.copyWith(currentId: id, cases: {...state.cases, id: next});
      }(),
      TestRunOutputEvent(:final line) => () {
        final next = [...state.output, line];
        final capped = next.length > maxOutputLines
            ? next.sublist(next.length - maxOutputLines)
            : next;
        return state.copyWith(output: List.unmodifiable(capped));
      }(),
      TestRunResultEvent(:final id, :final entry) => () {
        final nextCases = Map<String, TestCaseProgress>.from(state.cases)
          ..remove(id);
        return state.copyWith(
          results: {...state.results, id: entry},
          cases: nextCases,
          skipPending: false,
        );
      }(),
      TestRunDoneEvent(:final outcome, :final durationMs, :final error) =>
        state.copyWith(
          running: false,
          clearCurrentId: true,
          cases: const {},
          skipPending: false,
          outcome: outcome,
          durationMs: durationMs,
          error: error,
        ),
    };

TestsRunState requestTestSkip(TestsRunState state) =>
    state.running ? state.copyWith(skipPending: true) : state;

TestsRunState markTestSkipUnavailable(TestsRunState state) =>
    state.copyWith(skipPending: false, skipUnavailable: true);

bool canSkipTestRun(TestsRunState state) =>
    state.running &&
    !state.external &&
    !state.skipPending &&
    !state.skipUnavailable &&
    state.queued.isNotEmpty;

List<TestItem> filterTests(List<TestItem> items, String query) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return items;
  return items
      .where(
        (item) =>
            item.file.toLowerCase().contains(q) ||
            (item.title?.toLowerCase().contains(q) ?? false) ||
            item.workspace.toLowerCase().contains(q) ||
            item.kind.name.contains(q),
      )
      .toList();
}

({bool runAll, String query})? parseTestCommand(String input) {
  final match = RegExp(
    r'^\/tests?(?:\s+(.*))?$',
    caseSensitive: false,
  ).firstMatch(input.trim());
  if (match == null) return null;
  final arg = (match.group(1) ?? '').trim();
  if (arg.toLowerCase() == 'all') return (runAll: true, query: '');
  return (runAll: false, query: arg);
}

List<TestItem> failedTests(TestsRunState run, List<TestItem> items) => items
    .where((item) => run.results[item.id]?.status == TestStatus.failed)
    .toList();

String buildTestFixMessage(
  List<TestItem> failing,
  Map<String, TestResultEntry> results, {
  int maxOutputChars = 4000,
}) {
  final buf = StringBuffer('Please fix the following failing tests:\n');
  for (final item in failing) {
    buf.writeln('- ${item.file}');
    final out = results[item.id]?.output;
    if (out != null && out.isNotEmpty) {
      final clipped = out.length > maxOutputChars
          ? '${out.substring(0, maxOutputChars)}…'
          : out;
      buf.writeln('```\n$clipped\n```');
    }
  }
  return buf.toString().trim();
}

// Tests status bar helpers (tests-bar-utilities.ts)
const String testsBarStorageKey = 'mol_chat_show_tests_bar';

bool parseTestsBarVisible(String? raw) => raw != 'false';

bool? parseTestsBarArg(String args, bool current) {
  final word = args.trim().toLowerCase();
  if (word == 'on' || word == 'show' || word == 'bar on') return true;
  if (word == 'off' || word == 'hide' || word == 'bar off') return false;
  if (word == 'toggle' || word == 'bar') return !current;
  return null;
}

bool shouldShowTestsBar(TestsRunState run, List<TestItem> tests) =>
    tests.isNotEmpty ||
    run.running ||
    run.error != null ||
    run.outcome != null ||
    run.results.isNotEmpty;

enum TestsBarTone { idle, running, passing, failing, stopped, error }

class TestsBarSummary {
  const TestsBarSummary({
    required this.tone,
    required this.passed,
    required this.failed,
    required this.skipped,
    required this.remaining,
    required this.notRun,
    this.currentFile,
    this.currentTest,
  });

  final TestsBarTone tone;
  final int passed, failed, skipped, remaining, notRun;
  final String? currentFile, currentTest;
}

TestsBarSummary summariseTestsBar(TestsRunState run, List<TestItem> tests) {
  var passed = 0, failed = 0, skipped = 0;
  for (final entry in run.results.values) {
    switch (entry.status) {
      case TestStatus.passed:
        passed++;
      case TestStatus.failed:
        failed++;
      case TestStatus.skipped:
        skipped++;
    }
  }
  final byId = {for (final item in tests) item.id: item};
  final current = run.currentId == null ? null : byId[run.currentId!];
  final currentCase = run.currentId == null
      ? null
      : run.cases[run.currentId!]?.current;
  final currentTest = currentCase == null
      ? null
      : (currentCase.describe != null && currentCase.describe!.isNotEmpty
            ? '${currentCase.describe} › ${currentCase.title}'
            : currentCase.title);
  final done = passed + failed + skipped;
  final remaining = run.running ? math.max(0, run.queued.length - done) : 0;
  final notRun = tests
      .where((item) => !run.results.containsKey(item.id))
      .length;
  final tone = run.running
      ? TestsBarTone.running
      : run.error != null
      ? TestsBarTone.error
      : (run.outcome == TestRunOutcome.cancelled ||
            run.outcome == TestRunOutcome.skippedByUser)
      ? TestsBarTone.stopped
      : failed > 0
      ? TestsBarTone.failing
      : passed > 0
      ? TestsBarTone.passing
      : TestsBarTone.idle;

  return TestsBarSummary(
    tone: tone,
    passed: passed,
    failed: failed,
    skipped: skipped,
    remaining: remaining,
    notRun: notRun,
    currentFile: current?.title ?? current?.file,
    currentTest: currentTest,
  );
}

String testsRunningLabel(
  TestsRunState run, {
  String agentName = bindingDefaultAgentName,
}) {
  if (!run.external) {
    return t('ide.tests.running', defaultValue: 'Running…');
  }
  if (run.source == TestRunSource.agent) {
    return t(
      'ide.tests.runningAgent',
      values: {'agent': agentName},
      defaultValue: '{{agent}} is running tests…',
    );
  }
  if (run.source == TestRunSource.platform) {
    return t('ide.tests.runningPlatform', defaultValue: 'Checking the deploy…');
  }
  return t(
    'ide.tests.runningElsewhere',
    defaultValue: 'Running in another tab…',
  );
}

String testsBarLabel(TestsBarSummary summary) => switch (summary.tone) {
  TestsBarTone.running =>
    summary.remaining > 0
        ? t(
            'ide.testsBar.running',
            values: {'remaining': summary.remaining},
            defaultValue: 'Running tests — {{remaining}} to go',
          )
        : t('ide.testsBar.runningLast', defaultValue: 'Running tests'),
  TestsBarTone.error => t(
    'ide.testsBar.error',
    defaultValue: 'Test run failed to finish',
  ),
  TestsBarTone.stopped => t(
    'ide.testsBar.stopped',
    defaultValue: 'Test run stopped',
  ),
  TestsBarTone.failing => t(
    'ide.testsBar.failing',
    values: {'failed': summary.failed, 'passed': summary.passed},
    defaultValue: '{{failed}} failing, {{passed}} passing',
  ),
  TestsBarTone.passing =>
    summary.skipped > 0
        ? t(
            'ide.testsBar.passingWithSkips',
            values: {'passed': summary.passed, 'skipped': summary.skipped},
            defaultValue: '{{passed}} passing, {{skipped}} skipped',
          )
        : t(
            'ide.testsBar.passing',
            values: {'passed': summary.passed},
            defaultValue: 'All {{passed}} passing',
          ),
  TestsBarTone.idle => t(
    'ide.testsBar.notRun',
    count: summary.notRun,
    values: {'count': summary.notRun},
    defaultValue: summary.notRun == 1
        ? '{{count}} test not run yet'
        : '{{count}} tests not run yet',
  ),
};

String testsChipLabel(TestsBarSummary summary) => switch (summary.tone) {
  TestsBarTone.running => t(
    'ide.testsBar.runningLast',
    defaultValue: 'Running tests',
  ),
  TestsBarTone.failing =>
    '${summary.failed} ${t('ide.testsBar.failedLabel', defaultValue: 'failing')}',
  TestsBarTone.passing =>
    '${summary.passed} ${t('ide.testsBar.passedLabel', defaultValue: 'passing')}',
  _ => testsBarLabel(summary),
};
