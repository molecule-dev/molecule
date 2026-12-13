import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:molecule_core/molecule_core.dart';

import '../ide_picker.dart';
import '../live_preview.dart';
import '../preferences.dart';
import '../storage.dart';
import '../workspace.dart';

// ---------------------------------------------------------------------------
// Slash-command metadata & registry (command-metadata.ts)
// ---------------------------------------------------------------------------

enum CommandCategoryKey { context, code, collaborate, model, settings, support }

class CommandCategory {
  const CommandCategory(this.key, this.label);
  final CommandCategoryKey key;
  final String label;
}

const List<CommandCategory> commandCategories = [
  CommandCategory(CommandCategoryKey.context, 'Context'),
  CommandCategory(CommandCategoryKey.code, 'Code'),
  CommandCategory(CommandCategoryKey.collaborate, 'Collaborate'),
  CommandCategory(CommandCategoryKey.model, 'Model'),
  CommandCategory(CommandCategoryKey.settings, 'Settings'),
  CommandCategory(CommandCategoryKey.support, 'Support'),
];

class CommandDef {
  const CommandDef({
    required this.id,
    required this.label,
    required this.description,
    required this.category,
    this.usage,
    this.aliases = const [],
    this.sideChannel = false,
    this.viewerSafe = false,
  });

  final String id;
  final String label;
  final String description;
  final CommandCategoryKey category;
  final String? usage;
  final List<String> aliases;
  final bool sideChannel;
  final bool viewerSafe;
}

const List<CommandDef> ideCommands = [
  // Context
  CommandDef(
    id: 'clear',
    label: '/clear',
    description: 'Clear conversation',
    category: CommandCategoryKey.context,
  ),
  CommandDef(
    id: 'compact',
    label: '/compact',
    description: 'Compress context to free space',
    category: CommandCategoryKey.context,
  ),
  CommandDef(
    id: 'cost',
    label: '/cost',
    description: "Show token usage & share of the project's AI allowance",
    category: CommandCategoryKey.context,
    viewerSafe: true,
  ),
  CommandDef(
    id: 'skills',
    label: '/skills',
    description: 'Browse & load project skills',
    category: CommandCategoryKey.context,
    usage: '/skills [query]',
  ),
  // Code
  CommandDef(
    id: 'commit',
    label: '/commit',
    description: 'Commit current changes',
    category: CommandCategoryKey.code,
  ),
  CommandDef(
    id: 'explain',
    label: '/explain',
    description: 'Explain code (e.g. /explain @file)',
    category: CommandCategoryKey.code,
    usage: '/explain [@file | topic]',
  ),
  CommandDef(
    id: 'lint',
    label: '/lint',
    description: 'Run linter and fix issues',
    category: CommandCategoryKey.code,
    usage: '/lint [path]',
  ),
  CommandDef(
    id: 'test',
    label: '/test',
    description: "List and run the project's tests",
    category: CommandCategoryKey.code,
    usage: '/test [query | all]',
    aliases: ['tests'],
    viewerSafe: true,
  ),
  CommandDef(
    id: 'undo',
    label: '/undo',
    description: "Revert last AI turn's file changes",
    category: CommandCategoryKey.code,
  ),
  CommandDef(
    id: 'scripts',
    label: '/scripts',
    description: 'Browse & run saved scripts and built-in actions',
    category: CommandCategoryKey.code,
    usage: '/scripts [query]',
  ),
  CommandDef(
    id: 'run',
    label: '/run',
    description: 'Run a saved script or built-in by name',
    category: CommandCategoryKey.code,
    usage: '/run <name> [--option value]',
  ),
  CommandDef(
    id: 'autocommit',
    label: '/autocommit',
    description: 'Auto-commit N seconds after the last file change (0 cancels)',
    category: CommandCategoryKey.code,
    usage: '/autocommit <seconds>',
  ),
  CommandDef(
    id: 'autofix',
    label: '/autofix',
    description: 'Toggle auto-fix after AI file changes',
    category: CommandCategoryKey.code,
  ),
  CommandDef(
    id: 'autoapprove',
    label: '/autoapprove',
    description:
        'Toggle auto-approving destructive commands (skip the Proceed confirm)',
    category: CommandCategoryKey.code,
  ),
  // Collaborate
  CommandDef(
    id: 'share',
    label: '/share',
    description: 'Create a public share link for this project',
    category: CommandCategoryKey.collaborate,
    usage: '/share [viewer | commenter | editor | owner]',
  ),
  // Model
  CommandDef(
    id: 'model',
    label: '/model',
    description: 'Switch the model for any mode (plan, execute, commit messages, compaction)',
    category: CommandCategoryKey.model,
    usage: '/model [name | --plan | --execute | --commit | --compact]',
  ),
  CommandDef(
    id: 'plan',
    label: '/plan',
    description: 'Toggle plan/execute mode',
    category: CommandCategoryKey.model,
  ),
  CommandDef(
    id: 'maxloops',
    label: '/maxloops',
    description: 'Set max tool iterations',
    category: CommandCategoryKey.model,
    usage: '/maxloops <n>',
  ),
  CommandDef(
    id: 'effort',
    label: '/effort',
    description: "Pick reasoning effort per mode from the model's own levels",
    category: CommandCategoryKey.model,
    usage: '/effort [--plan|--execute] [level]',
  ),
  // Settings
  CommandDef(
    id: 'settings',
    label: '/settings',
    description: "View & change {{agentName}}'s settings",
    category: CommandCategoryKey.settings,
    viewerSafe: true,
  ),
  CommandDef(
    id: 'sounds',
    label: '/sounds',
    description: 'Notification sounds',
    category: CommandCategoryKey.settings,
    viewerSafe: true,
  ),
  CommandDef(
    id: 'timestamps',
    label: '/timestamps',
    description: 'Show or hide the time on chat messages and events',
    category: CommandCategoryKey.settings,
    usage: '/timestamps [on | off]',
    viewerSafe: true,
  ),
  CommandDef(
    id: 'mic',
    label: '/mic',
    description: 'Choose the dictation engine (on-device / browser native)',
    category: CommandCategoryKey.settings,
    viewerSafe: true,
  ),
  CommandDef(
    id: 'dictate',
    label: '/dictate',
    description: 'Choose the dictation engine (alias for /mic)',
    category: CommandCategoryKey.settings,
    viewerSafe: true,
  ),
  // Support
  CommandDef(
    id: 'help',
    label: '/help',
    description: 'Workflow guide & tips',
    category: CommandCategoryKey.support,
    viewerSafe: true,
  ),
  CommandDef(
    id: 'report',
    label: '/report',
    description: 'Report a bug or send feedback',
    category: CommandCategoryKey.support,
    usage: '/report [title]',
    viewerSafe: true,
  ),
  CommandDef(
    id: 'bug',
    label: '/bug',
    description: 'Report a bug (alias for /report)',
    category: CommandCategoryKey.support,
    usage: '/bug [title]',
    viewerSafe: true,
  ),
  CommandDef(
    id: 'version',
    label: '/version',
    description: 'Show the app version',
    category: CommandCategoryKey.support,
    viewerSafe: true,
  ),
];

typedef CommandGroup = ({CommandCategory category, List<CommandDef> commands});

List<CommandGroup> groupCommandsByCategory({
  List<CommandDef> commands = ideCommands,
  List<CommandCategory> categories = commandCategories,
}) {
  final groups = <CommandGroup>[];
  for (final category in categories) {
    final matching = commands.where((c) => c.category == category.key).toList();
    if (matching.isNotEmpty) {
      groups.add((category: category, commands: matching));
    }
  }
  return groups;
}

bool matchesSideChannelCommand(List<CommandDef>? defs, String text) {
  if (defs == null || defs.isEmpty) return false;
  final match = RegExp(r'^\/([a-zA-Z0-9_-]+)(?:\s|$)').firstMatch(text.trim());
  if (match == null) return false;
  final token = match.group(1)!.toLowerCase();
  return defs.any(
    (def) =>
        def.sideChannel &&
        (def.id.toLowerCase() == token ||
            def.aliases.any((a) => a.toLowerCase() == token)),
  );
}

bool viewerCommandAllowed(CommandDef command, {required bool isViewer}) =>
    !isViewer || command.viewerSafe;

List<CommandDef> filterCommandMenu(
  String query, {
  List<CommandDef> commands = ideCommands,
  bool isViewer = false,
}) {
  final q = query.trim().toLowerCase().replaceFirst(RegExp(r'^/'), '');
  return commands.where((c) {
    if (!viewerCommandAllowed(c, isViewer: isViewer)) return false;
    if (q.isEmpty) return true;
    return c.id.toLowerCase().contains(q) ||
        c.label.toLowerCase().contains(q) ||
        c.description.toLowerCase().contains(q) ||
        c.aliases.any((a) => a.toLowerCase().contains(q));
  }).toList();
}

// ---------------------------------------------------------------------------
// Settings metadata & sound preferences (settings-metadata.ts + chat-settings-utilities.ts)
// ---------------------------------------------------------------------------

enum SettingKey {
  model,
  planModel,
  executeModel,
  commitModel,
  compactModel,
  mode,
  effort,
  maxLoops,
  autoFix,
  autoCommit,
  hooks,
  autoApproveCommands,
  sounds,
  timestamps,
}

class SettingMeta {
  const SettingMeta({
    required this.id,
    required this.label,
    required this.description,
    this.editCommand,
    this.editInput,
  });

  final SettingKey id;
  final String label;
  final String description;
  final String? editCommand;
  final String? editInput;
}

const List<SettingMeta> ideSettings = [
  SettingMeta(
    id: SettingKey.model,
    label: 'Default model',
    description:
        "The model {{agentName}} uses when a mode-specific model isn't set.",
    editCommand: 'model',
  ),
  SettingMeta(
    id: SettingKey.planModel,
    label: 'Plan-mode model',
    description: 'The model used in plan mode. Falls back to the default model when unset.',
    editCommand: 'model',
    editInput: '/model --plan',
  ),
  SettingMeta(
    id: SettingKey.executeModel,
    label: 'Execute-mode model',
    description: 'The model used in execute mode. Falls back to the default model when unset.',
    editCommand: 'model',
    editInput: '/model --execute',
  ),
  SettingMeta(
    id: SettingKey.commitModel,
    label: 'Commit-message model',
    description: 'The model that writes commit messages. Falls back to a fast default when unset.',
    editCommand: 'model',
    editInput: '/model --commit',
  ),
  SettingMeta(
    id: SettingKey.compactModel,
    label: 'Compaction model',
    description: 'The model that summarizes older messages when the conversation nears its context limit. Falls back to a fast default when unset.',
    editCommand: 'model',
    editInput: '/model --compact',
  ),
  SettingMeta(
    id: SettingKey.mode,
    label: 'Mode',
    description: 'Plan mode researches and proposes without editing files; execute mode writes code.',
    editCommand: 'plan',
  ),
  SettingMeta(
    id: SettingKey.effort,
    label: 'Reasoning effort',
    description: "How hard {{agentName}} thinks, set per mode using each mode's model-native levels (e.g. high/xhigh); also scales the agent loop budget.",
    editCommand: 'effort',
  ),
  SettingMeta(
    id: SettingKey.maxLoops,
    label: 'Max tool iterations',
    description: 'Upper bound on the tool calls {{agentName}} runs in one turn before it pauses for you.',
    editCommand: 'maxloops',
  ),
  SettingMeta(
    id: SettingKey.autoFix,
    label: 'Auto-fix',
    description: 'After AI edits, re-run type-check and lint and feed any errors back so {{agentName}} fixes them.',
    editCommand: 'autofix',
  ),
  SettingMeta(
    id: SettingKey.autoCommit,
    label: 'Auto-commit',
    description: 'Automatically commit your work a set number of seconds after the last file change — on by default (5s; 0 = off), and it waits until {{agentName}} finishes its turn before committing.',
    editCommand: 'autocommit',
  ),
  SettingMeta(
    id: SettingKey.hooks,
    label: 'Hooks',
    description: "Shell commands that run before tool actions and can gate them. Configure them in your project's agent settings file.",
  ),
  SettingMeta(
    id: SettingKey.autoApproveCommands,
    label: 'Auto-approve commands',
    description: "Skip the 'Proceed?' confirmation before {{agentName}} runs a bulk/destructive command.",
    editCommand: 'autoapprove',
  ),
  SettingMeta(
    id: SettingKey.sounds,
    label: 'Notification sounds',
    description: 'Per-event notification sounds for responses, errors, file changes, and more.',
    editCommand: 'sounds',
  ),
  SettingMeta(
    id: SettingKey.timestamps,
    label: 'Timestamps',
    description: 'Show the time on every chat message and event. Off by default; your own messages and critical events always show it. This device only.',
    editCommand: 'timestamps',
  ),
];

String settingLabel(SettingKey id) {
  final meta = ideSettings.firstWhere((s) => s.id == id);
  return t('ide.chat.settings.${id.name}.label', defaultValue: meta.label);
}

String settingDescription(
  SettingKey id, {
  Map<String, Object?> values = const {'agentName': 'the assistant'},
}) {
  final meta = ideSettings.firstWhere((s) => s.id == id);
  return t(
    'ide.chat.settings.${id.name}.desc',
    values: values,
    defaultValue: meta.description,
  );
}

enum SoundEvent { responseDone, error, fileChange, askUser, testFail }

enum SoundMode { off, unfocused, always }

const String soundsStorageKey = 'mol_chat_sounds';

const Map<SoundEvent, SoundMode> defaultSoundsConfig = {
  SoundEvent.responseDone: SoundMode.unfocused,
  SoundEvent.error: SoundMode.unfocused,
  SoundEvent.fileChange: SoundMode.off,
  SoundEvent.askUser: SoundMode.always,
  SoundEvent.testFail: SoundMode.unfocused,
};

bool isSoundMode(String value) =>
    SoundMode.values.any((m) => m.name == value.toLowerCase());

Map<SoundEvent, SoundMode> parseSoundsConfig(Map<String, Object?>? raw) {
  final result = Map<SoundEvent, SoundMode>.from(defaultSoundsConfig);
  if (raw == null) return result;
  for (final event in SoundEvent.values) {
    final v = raw[event.name];
    if (v is String && isSoundMode(v)) {
      result[event] = SoundMode.values.byName(v.toLowerCase());
    }
  }
  return result;
}

Map<SoundEvent, SoundMode> mergeSoundsConfig(
  Map<SoundEvent, SoundMode> current,
  Map<SoundEvent, SoundMode> patch,
) => {...current, ...patch};

Map<SoundEvent, SoundMode> cycleSoundsConfig(
  Map<SoundEvent, SoundMode> current,
  SoundEvent event,
) {
  final existing = current[event] ?? SoundMode.off;
  final next = SoundMode.values[(existing.index + 1) % SoundMode.values.length];
  return {...current, event: next};
}

bool shouldPlaySound(
  Map<SoundEvent, SoundMode> config,
  SoundEvent event, {
  required bool windowFocused,
}) {
  final mode = config[event] ?? SoundMode.off;
  return switch (mode) {
    SoundMode.off => false,
    SoundMode.always => true,
    SoundMode.unfocused => !windowFocused,
  };
}

String soundModeLabel(SoundMode mode) => switch (mode) {
  SoundMode.off => t('ide.chat.sounds.off', defaultValue: 'Off'),
  SoundMode.unfocused => t(
    'ide.chat.sounds.unfocused',
    defaultValue: 'When unfocused',
  ),
  SoundMode.always => t('ide.chat.sounds.always', defaultValue: 'Always'),
};

String soundEventLabel(SoundEvent event) => switch (event) {
  SoundEvent.responseDone => t(
    'ide.chat.sounds.responseDone',
    defaultValue: 'Response complete',
  ),
  SoundEvent.error => t('ide.chat.sounds.error', defaultValue: 'Error'),
  SoundEvent.fileChange => t(
    'ide.chat.sounds.fileChange',
    defaultValue: 'File changed',
  ),
  SoundEvent.askUser => t(
    'ide.chat.sounds.askUser',
    defaultValue: 'Needs input',
  ),
  SoundEvent.testFail => t(
    'ide.chat.sounds.testFail',
    defaultValue: 'Test failed',
  ),
};

String summarizeSounds(Map<SoundEvent, SoundMode> config) {
  final active = config.values.where((m) => m != SoundMode.off).length;
  if (active == 0) return t('ide.chat.sounds.allOff', defaultValue: 'Off');
  if (active == config.length) {
    return t('ide.chat.sounds.allOn', defaultValue: 'All on');
  }
  return '$active/${config.length}';
}

class ChatProjectSettings {
  const ChatProjectSettings({
    this.chatModel,
    this.planModel,
    this.executeModel,
    this.commitModel,
    this.compactModel,
    this.mode = 'execute',
    this.effortLevel,
    this.effortByMode = const {},
    this.maxLoops = 50,
    this.autoFix = true,
    this.autoCommitSeconds = 5,
    this.autoApproveCommands = false,
    this.hooksCount = 0,
  });

  final String? chatModel;
  final String? planModel;
  final String? executeModel;
  final String? commitModel;
  final String? compactModel;
  final String mode;
  final String? effortLevel;
  final Map<String, String> effortByMode;
  final int maxLoops;
  final bool autoFix;
  final int autoCommitSeconds;
  final bool autoApproveCommands;
  final int hooksCount;
}

ChatProjectSettings parseChatProjectSettings(Map<String, Object?>? raw) {
  if (raw == null) return const ChatProjectSettings();
  final rawEffortMap = raw['effortByMode'];
  final effortByMode = rawEffortMap is Map
      ? {
          for (final entry in rawEffortMap.entries)
            if (entry.key is String && entry.value is String)
              entry.key as String: entry.value as String,
        }
      : const <String, String>{};
  final rawCommit = raw['autoCommitSeconds'];
  final autoCommit = rawCommit is num && rawCommit.isFinite
      ? rawCommit.floor().clamp(0, 86400)
      : 5;
  final rawLoops = raw['maxLoops'];
  final maxLoops = rawLoops is num && rawLoops.isFinite && rawLoops >= 1
      ? rawLoops.floor()
      : 50;
  return ChatProjectSettings(
    chatModel: raw['chatModel'] as String?,
    planModel: raw['planModel'] as String?,
    executeModel: raw['executeModel'] as String?,
    commitModel: raw['commitModel'] as String?,
    compactModel: raw['compactModel'] as String?,
    mode: (raw['mode'] as String?) ?? 'execute',
    effortLevel: raw['effortLevel'] as String?,
    effortByMode: Map.unmodifiable(effortByMode),
    maxLoops: maxLoops,
    autoFix: raw['autoFix'] as bool? ?? true,
    autoCommitSeconds: autoCommit,
    autoApproveCommands: raw['autoApproveCommands'] as bool? ?? false,
    hooksCount: raw['hooks'] is List ? (raw['hooks'] as List).length : 0,
  );
}

typedef SettingRow = ({
  SettingMeta meta,
  String label,
  String description,
  String value,
});

List<SettingRow> buildSettingsList(
  ChatProjectSettings settings, {
  Map<SoundEvent, SoundMode> sounds = defaultSoundsConfig,
  bool timestampsVisible = false,
  String agentName = 'the assistant',
}) {
  final valuesMap = <SettingKey, String>{
    SettingKey.model: settings.chatModel ?? 'Default',
    SettingKey.planModel: settings.planModel ?? 'Default',
    SettingKey.executeModel: settings.executeModel ?? 'Default',
    SettingKey.commitModel: settings.commitModel ?? 'Fast default',
    SettingKey.compactModel: settings.compactModel ?? 'Fast default',
    SettingKey.mode: settings.mode,
    SettingKey.effort:
        settings.effortByMode[settings.mode] ??
        settings.effortLevel ??
        'Default',
    SettingKey.maxLoops: '${settings.maxLoops}',
    SettingKey.autoFix: settings.autoFix ? 'On' : 'Off',
    SettingKey.autoCommit: settings.autoCommitSeconds > 0
        ? '${settings.autoCommitSeconds}s'
        : 'Off',
    SettingKey.hooks: settings.hooksCount > 0
        ? '${settings.hooksCount} configured'
        : 'None',
    SettingKey.autoApproveCommands: settings.autoApproveCommands ? 'On' : 'Off',
    SettingKey.sounds: summarizeSounds(sounds),
    SettingKey.timestamps: timestampsVisible ? 'On' : 'Off',
  };
  return [
    for (final meta in ideSettings)
      (
        meta: meta,
        label: settingLabel(meta.id),
        description: settingDescription(
          meta.id,
          values: {'agentName': agentName},
        ),
        value: valuesMap[meta.id]!,
      ),
  ];
}

// ---------------------------------------------------------------------------
// Keyboard shortcut matching & platform formatting (keyboard-shortcut-utilities.ts)
// ---------------------------------------------------------------------------

class IdeKeyboardShortcut {
  const IdeKeyboardShortcut({
    required this.id,
    required this.keys,
    required this.label,
    required this.handler,
    this.category = 'General',
    this.allowInInput = false,
    this.allowInEditor = false,
  });

  final String id;
  final String keys;
  final String label;
  final VoidCallback handler;
  final String category;
  final bool allowInInput;
  final bool allowInEditor;
}

String normalizeShortcutKeys(String keys) =>
    keys.toLowerCase().split('+').map((s) => s.trim()).join('+');

String serializeKeyEvent(
  KeyEvent event, {
  bool? isMac,
  bool metaPressed = false,
  bool ctrlPressed = false,
  bool altPressed = false,
  bool shiftPressed = false,
}) {
  final mac =
      isMac ??
      (defaultTargetPlatform == TargetPlatform.macOS ||
          defaultTargetPlatform == TargetPlatform.iOS);
  final parts = <String>[];
  if (mac ? metaPressed : ctrlPressed) parts.add('mod');
  if (mac && ctrlPressed) parts.add('ctrl');
  if (altPressed) parts.add('alt');
  if (shiftPressed) parts.add('shift');
  final raw = event.logicalKey.keyLabel;
  final normalizedKey = switch (raw.toLowerCase()) {
    ' ' => 'space',
    final k => k,
  };
  parts.add(normalizedKey);
  return parts.join('+');
}

String formatShortcutForPlatform(String keys, {bool? isMac}) {
  final mac =
      isMac ??
      (defaultTargetPlatform == TargetPlatform.macOS ||
          defaultTargetPlatform == TargetPlatform.iOS);
  return normalizeShortcutKeys(keys)
      .split('+')
      .map(
        (part) => switch (part) {
          'mod' => mac ? '⌘' : 'Ctrl',
          'ctrl' => mac ? '⌃' : 'Ctrl',
          'alt' => mac ? '⌥' : 'Alt',
          'shift' => mac ? '⇧' : 'Shift',
          'enter' => '↵',
          'escape' => 'Esc',
          final other => other.length == 1 ? other.toUpperCase() : other,
        },
      )
      .join(mac ? '' : '+');
}

bool isShortcutBlockedByFocus(
  IdeKeyboardShortcut shortcut, {
  bool inputFocused = false,
  bool editorFocused = false,
}) {
  if (editorFocused) return !shortcut.allowInEditor;
  return !shortcut.allowInInput && inputFocused;
}

IdeKeyboardShortcut? findKeyboardShortcut(
  List<IdeKeyboardShortcut> shortcuts,
  String serializedCombo, {
  bool inputFocused = false,
  bool editorFocused = false,
}) {
  final combo = normalizeShortcutKeys(serializedCombo);
  for (final shortcut in shortcuts) {
    if (normalizeShortcutKeys(shortcut.keys) == combo &&
        !isShortcutBlockedByFocus(
          shortcut,
          inputFocused: inputFocused,
          editorFocused: editorFocused,
        )) {
      return shortcut;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Viewport queries & IDE custom icons (viewport-queries.ts, icon-names.ts)
// ---------------------------------------------------------------------------

const double narrowViewportBreakpoint = 767.0;
const String narrowViewportQuery = '(max-width: 767px)';
const String coarsePointerQuery = '(pointer: coarse)';

bool isNarrowViewport(double width) => width <= narrowViewportBreakpoint;

const Set<String> ideCustomIconNames = {
  'browser',
  'chat',
  'device-desktop',
  'device-mobile',
  'device-tablet',
  'hash',
  'rotate',
  'star-outline',
};

// ---------------------------------------------------------------------------
// Custom event card registry (customEventCards.ts)
// ---------------------------------------------------------------------------

enum ChatEventCardTone { info, gold, upgrade, success, signup }

class ChatEventCardAction {
  const ChatEventCardAction({
    required this.label,
    this.href,
    this.onClick,
    this.code = false,
    this.color,
  });

  final String label;
  final String? href;
  final VoidCallback? onClick;
  final bool code;
  final String? color;
}

class ChatEventCardCode {
  const ChatEventCardCode(this.code);
  final String code;
}

class ChatEventCard {
  const ChatEventCard({
    required this.text,
    this.actions = const [],
    this.content = const [],
    this.emphasized = false,
    this.tone,
    this.icon,
    this.coversLimitType,
    this.critical = false,
  });

  final String text;
  final List<ChatEventCardAction> actions;

  /// Elements are `String`, [ChatEventCardCode], or [ChatEventCardAction].
  final List<Object> content;
  final bool emphasized;
  final ChatEventCardTone? tone;
  final String? icon;
  final String? coversLimitType;
  final bool critical;
}

typedef ChatEventCardFactory = ChatEventCard? Function(
  Map<String, Object?>? data,
);

final Map<String, ChatEventCardFactory> _customEventCardRegistry = {};

void registerCustomEventCard(String name, ChatEventCardFactory factory) {
  _customEventCardRegistry[name] = factory;
}

ChatEventCardFactory? getCustomEventCardFactory(String name) =>
    _customEventCardRegistry[name];

void clearCustomEventCardsForTests() => _customEventCardRegistry.clear();

// ---------------------------------------------------------------------------
// Device cycle & dimensions (device-cycle.ts)
// ---------------------------------------------------------------------------

enum PreviewOrientation { portrait, landscape }

class DeviceDimensions {
  const DeviceDimensions({
    required this.width,
    required this.height,
    required this.rotatable,
  });

  /// Logical pixel width (`null` means 100% fluid width).
  final double? width;

  /// Logical pixel height (`null` means 100% fluid height).
  final double? height;
  final bool rotatable;
}

const List<DeviceFrame> deviceFrames = [
  DeviceFrame.none,
  DeviceFrame.desktop,
  DeviceFrame.tablet,
  DeviceFrame.mobile,
];

const Map<DeviceFrame, ({String icon, String labelKey, String label})>
deviceMeta = {
  DeviceFrame.none: (
    icon: 'browser',
    labelKey: 'ide.device.responsive',
    label: 'Responsive',
  ),
  DeviceFrame.desktop: (
    icon: 'device-desktop',
    labelKey: 'ide.device.desktop',
    label: 'Desktop',
  ),
  DeviceFrame.tablet: (
    icon: 'device-tablet',
    labelKey: 'ide.device.tablet',
    label: 'Tablet',
  ),
  DeviceFrame.mobile: (
    icon: 'device-mobile',
    labelKey: 'ide.device.mobile',
    label: 'Mobile',
  ),
};

const Map<DeviceFrame, DeviceDimensions> deviceDimensions = {
  DeviceFrame.none: DeviceDimensions(
    width: null,
    height: null,
    rotatable: false,
  ),
  DeviceFrame.desktop: DeviceDimensions(
    width: null,
    height: null,
    rotatable: false,
  ),
  DeviceFrame.tablet: DeviceDimensions(
    width: 768,
    height: 1024,
    rotatable: true,
  ),
  DeviceFrame.mobile: DeviceDimensions(
    width: 375,
    height: 667,
    rotatable: true,
  ),
};

bool isDeviceRotatable(DeviceFrame device) =>
    deviceDimensions[device]!.rotatable;

({double? width, double? height}) resolveDeviceSize(
  DeviceFrame device,
  PreviewOrientation orientation,
) {
  final dims = deviceDimensions[device]!;
  if (!dims.rotatable || dims.height == null) {
    return (width: dims.width, height: null);
  }
  return orientation == PreviewOrientation.landscape
      ? (width: dims.height, height: dims.width)
      : (width: dims.width, height: dims.height);
}

String deviceIconName(DeviceFrame device) => deviceMeta[device]!.icon;

// ---------------------------------------------------------------------------
// Search exclusions, workspace layout sizing, explorer persistence, quick picker
// ---------------------------------------------------------------------------

const List<String> defaultSearchExcludedDirs = [
  'node_modules',
  'bower_components',
  '.git',
  '.svn',
  '.hg',
  'CVS',
  'dist',
  '.next',
  '.vite',
  'molecule',
];

const double minPanelPercent = 10.0;
const double maxPanelPercent = 80.0;

double livePanelSize(
  WorkspaceLayout layout,
  List<PanelConfig> panelConfigs,
  int index,
) {
  final equal = (100 / (panelConfigs.isEmpty ? 1 : panelConfigs.length))
      .floorToDouble();
  if (index < 0 || index >= panelConfigs.length) return equal;
  final config = panelConfigs[index];
  final group = layout.sizes[config.position];
  if (group != null) {
    var idxInGroup = 0;
    for (var i = 0; i < index; i++) {
      if (panelConfigs[i].position == config.position) idxInGroup++;
    }
    if (idxInGroup < group.length && group[idxInGroup].isFinite) {
      return group[idxInGroup];
    }
  }
  return config.defaultSize ?? equal;
}

typedef FileExplorerExpandState = ({
  Set<String> expanded,
  Set<String> collapsed,
});

FileExplorerExpandState loadExpandState(
  String storageKey, {
  PreferenceStore? store,
}) {
  final pref = store ?? getPreferenceStore();
  final raw = pref.get<Object>(storageKey);
  if (raw is Map) {
    return (
      expanded: ((raw['expanded'] as List?) ?? const [])
          .whereType<String>()
          .toSet(),
      collapsed: ((raw['collapsed'] as List?) ?? const [])
          .whereType<String>()
          .toSet(),
    );
  }
  return (expanded: <String>{}, collapsed: <String>{});
}

void saveExpandState(
  String storageKey,
  FileExplorerExpandState state, {
  PreferenceStore? store,
}) {
  (store ?? getPreferenceStore()).set(storageKey, {
    'expanded': state.expanded.toList(),
    'collapsed': state.collapsed.toList(),
  });
}

VoidCallback watchExpandState(
  String storageKey,
  ValueChanged<FileExplorerExpandState> onChange, {
  PreferenceStore? store,
}) {
  final pref = store ?? getPreferenceStore();
  final stop = pref.subscribe(storageKey, (_) {
    onChange(loadExpandState(storageKey, store: pref));
  });
  unawaited(pref.hydrate([storageKey]));
  return stop;
}

/// Ranks [items] against [query] using [fuzzyScore], preserving source order on ties.
List<QuickPickerItem> rankQuickPickerItems(
  List<QuickPickerItem> items,
  String query,
) {
  final q = query.trim();
  if (q.isEmpty) return List.unmodifiable(items);
  final scored = [
    for (final (i, item) in items.indexed)
      (index: i, item: item, score: fuzzyScore(q, item.label)),
  ]..removeWhere((r) => r.score < 0);
  scored.sort(
    (a, b) => a.score == b.score
        ? a.index.compareTo(b.index)
        : b.score.compareTo(a.score),
  );
  return [for (final r in scored) r.item];
}

/// Helper to read/write string preferences cleanly from optional storage.
Future<void> writeStringPreference(
  StorageProvider? storage,
  String key,
  String value,
) async {
  if (storage == null) return;
  try {
    await storage.write(key, value);
  } catch (_) {
    return;
  }
}
