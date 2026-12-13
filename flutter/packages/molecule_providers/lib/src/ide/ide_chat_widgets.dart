import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import '../ai.dart';
import '../chat.dart';
import '../chat_timeline.dart';
import '../framework_bindings.dart';
import 'chat_controllers.dart';
import 'chat_utilities.dart';
import 'panels.dart';

// ---------------------------------------------------------------------------
// ActivityCard
// ---------------------------------------------------------------------------

class ActivityCard extends StatefulWidget {
  const ActivityCard({super.key, required this.activity});
  final ActivityRecord activity;

  @override
  State<ActivityCard> createState() => _ActivityCardState();
}

class _ActivityCardState extends State<ActivityCard> {
  bool _expanded = false;

  IconData _iconFor(ActivityType type) => switch (type) {
    ActivityType.email => Icons.mail_outline,
    ActivityType.sms => Icons.sms_outlined,
    ActivityType.push => Icons.notifications_outlined,
    ActivityType.webhook => Icons.link,
    ActivityType.channel => Icons.tag,
  };

  @override
  Widget build(BuildContext context) {
    final a = widget.activity;
    final palette = activityStatusColors(a.status);
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 4),
      child: InkWell(
        onTap: a.payload != null || a.result != null
            ? () => setState(() => _expanded = !_expanded)
            : null,
        child: Padding(
          padding: const EdgeInsets.all(10),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Icon(_iconFor(a.type), size: 16),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      activitySummaryLine(a),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const SizedBox(width: 8),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 2,
                    ),
                    decoration: BoxDecoration(
                      color: palette.bg,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Text(
                      activityStatusLabel(a.status),
                      style: TextStyle(color: palette.fg, fontSize: 12),
                    ),
                  ),
                ],
              ),
              if (_expanded) ...[
                const SizedBox(height: 8),
                if (a.payload != null)
                  Text(
                    a.payload.toString(),
                    style: const TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 12,
                    ),
                  ),
                if (a.result != null)
                  Text(
                    a.result.toString(),
                    style: const TextStyle(
                      fontFamily: 'monospace',
                      fontSize: 12,
                    ),
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// ToolCallCard
// ---------------------------------------------------------------------------

class ToolCallCard extends StatefulWidget {
  const ToolCallCard({
    super.key,
    required this.toolCall,
    this.isUndone = false,
    this.onUndo,
    this.onOpenFile,
  });

  final AiJson toolCall;
  final bool isUndone;
  final VoidCallback? onUndo;
  final ValueChanged<String>? onOpenFile;

  @override
  State<ToolCallCard> createState() => _ToolCallCardState();
}

class _ToolCallCardState extends State<ToolCallCard> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final name = widget.toolCall['name'] as String? ?? 'tool';
    final input = widget.toolCall['input'];
    final output = widget.toolCall['output'];
    final status = widget.toolCall['status'] as String? ?? 'done';
    final filePath = extractFilePath(input);
    final diff = widget.toolCall['fileDiff'] is Map
        ? widget.toolCall['fileDiff'] as Map
        : null;
    final stats = diff != null
        ? fileDiffStats(
            diff['original'] as String? ?? '',
            diff['modified'] as String? ?? '',
          )
        : null;

    return Card(
      margin: const EdgeInsets.symmetric(vertical: 4),
      child: Padding(
        padding: const EdgeInsets.all(10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(
                  status == 'error'
                      ? Icons.error_outline
                      : status == 'running'
                      ? Icons.hourglass_top
                      : Icons.check_circle_outline,
                  size: 16,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: InkWell(
                    onTap: () => setState(() => _expanded = !_expanded),
                    child: Text(toolLabel(name, input)),
                  ),
                ),
                if (stats != null) ...[
                  Text('+${stats.added}/-${stats.removed}'),
                  const SizedBox(width: 8),
                ],
                if (filePath != null && widget.onOpenFile != null)
                  IconButton(
                    tooltip: t('ide.tools.openFile', defaultValue: 'Open file'),
                    icon: const Icon(Icons.open_in_new, size: 15),
                    onPressed: () => widget.onOpenFile!(filePath),
                  ),
                if (widget.onUndo != null && !widget.isUndone)
                  TextButton(
                    onPressed: widget.onUndo,
                    child: Text(t('ide.tools.undo', defaultValue: 'Undo')),
                  ),
                if (widget.isUndone)
                  Text(t('ide.tools.undone', defaultValue: 'Undone')),
              ],
            ),
            if (_expanded && output != null) ...[
              const SizedBox(height: 6),
              Text(
                output.toString(),
                style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// TestsCard & TestStatusBar
// ---------------------------------------------------------------------------

class TestStatusBar extends StatelessWidget {
  const TestStatusBar({super.key, required this.controller, this.onOpenTests});

  final ChatTestsController controller;
  final VoidCallback? onOpenTests;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      if (!shouldShowTestsBar(controller.run, controller.tests)) {
        return const SizedBox.shrink();
      }
      final summary = controller.summary;
      return InkWell(
        onTap: onOpenTests,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
          child: Row(
            children: [
              Icon(
                summary.tone == TestsBarTone.failing
                    ? Icons.cancel_outlined
                    : summary.tone == TestsBarTone.passing
                    ? Icons.check_circle_outline
                    : Icons.science_outlined,
                size: 16,
              ),
              const SizedBox(width: 6),
              Expanded(child: Text(testsBarLabel(summary))),
              if (summary.currentTest != null)
                Text(summary.currentTest!, overflow: TextOverflow.ellipsis),
            ],
          ),
        ),
      );
    },
  );
}

class TestsCard extends StatefulWidget {
  const TestsCard({
    super.key,
    required this.controller,
    this.initialQuery = '',
    this.onFixWithAI,
    this.onClose,
  });

  final ChatTestsController controller;
  final String initialQuery;
  final ValueChanged<String>? onFixWithAI;
  final VoidCallback? onClose;

  @override
  State<TestsCard> createState() => _TestsCardState();
}

class _TestsCardState extends State<TestsCard> {
  late final _filter = TextEditingController(text: widget.initialQuery);

  @override
  void dispose() {
    _filter.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.controller,
    builder: (context, _) {
      final run = widget.controller.run;
      final filtered = filterTests(widget.controller.tests, _filter.text);
      final groups = groupTests(filtered);
      final failures = failedTests(run, widget.controller.tests);
      final canRun =
          widget.controller.canRunTests && widget.controller.testsAvailable;

      return Card(
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      run.running
                          ? testsRunningLabel(run)
                          : t('ide.tests.heading', defaultValue: 'Tests'),
                      style: Theme.of(context).textTheme.titleSmall,
                    ),
                  ),
                  if (!run.running)
                    FilledButton.tonal(
                      onPressed: canRun && filtered.isNotEmpty
                          ? () => widget.controller.runSelected([
                              for (final item in filtered) item.id,
                            ])
                          : null,
                      child: Text(
                        t('ide.tests.runAll', defaultValue: 'Run all'),
                      ),
                    )
                  else ...[
                    if (canSkipTestRun(run))
                      TextButton(
                        onPressed: () =>
                            unawaited(widget.controller.skipCurrent()),
                        child: Text(t('ide.tests.skip', defaultValue: 'Skip')),
                      ),
                    TextButton(
                      onPressed: widget.controller.cancel,
                      child: Text(t('ide.tests.stop', defaultValue: 'Stop')),
                    ),
                  ],
                  if (widget.onClose != null)
                    IconButton(
                      onPressed: widget.onClose,
                      icon: const Icon(Icons.close, size: 16),
                    ),
                ],
              ),
              if (!widget.controller.canRunTests)
                Text(
                  t(
                    'ide.tests.viewerReadOnly',
                    defaultValue: 'Viewers cannot run tests.',
                  ),
                )
              else if (!widget.controller.testsAvailable)
                Text(
                  t(
                    'ide.tests.unavailable',
                    defaultValue: 'Environment is not running.',
                  ),
                ),
              const SizedBox(height: 8),
              TextField(
                controller: _filter,
                onChanged: (_) => setState(() {}),
                decoration: InputDecoration(
                  isDense: true,
                  hintText: t(
                    'ide.tests.filter',
                    defaultValue: 'Filter tests…',
                  ),
                  prefixIcon: const Icon(Icons.search, size: 16),
                ),
              ),
              const SizedBox(height: 8),
              if (groups.isEmpty)
                Text(t('ide.tests.empty', defaultValue: 'No matching tests'))
              else
                for (final group in groups) ...[
                  Text(
                    '${group.kind.name.toUpperCase()}${group.label != null ? ' · ${group.label}' : ''}',
                    style: Theme.of(context).textTheme.labelMedium,
                  ),
                  for (final item in group.items)
                    ListTile(
                      dense: true,
                      title: Text(item.title ?? item.file),
                      subtitle: Text(item.file),
                      trailing: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (run.results[item.id] case final res?)
                            Text(res.status.name),
                          IconButton(
                            tooltip: t('ide.tests.runOne', defaultValue: 'Run'),
                            icon: const Icon(Icons.play_arrow, size: 16),
                            onPressed: canRun && !run.running
                                ? () => widget.controller.runSelected([item.id])
                                : null,
                          ),
                        ],
                      ),
                    ),
                ],
              if (failures.isNotEmpty && widget.onFixWithAI != null)
                Align(
                  alignment: Alignment.centerRight,
                  child: FilledButton(
                    onPressed: () => widget.onFixWithAI!(
                      buildTestFixMessage(failures, run.results),
                    ),
                    child: Text(
                      t(
                        'ide.tests.fixFailures',
                        defaultValue: 'Fix failures with AI',
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      );
    },
  );
}

// ---------------------------------------------------------------------------
// Chat sub-parts: NoticeCard, TipCard, HelpCard, SettingsCard, AutoCommitBadge,
//                 ContextUsageIndicator, UserAvatar, ChatTimestamp, ThinkingBlock,
//                 VerificationBadge, StreamingIndicator
// ---------------------------------------------------------------------------

class NoticeCard extends StatelessWidget {
  const NoticeCard({super.key, required this.card});
  final ChatEventCard card;

  @override
  Widget build(BuildContext context) {
    final accent = chatCardToneAccent(card.tone);
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 4),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: accent.withValues(alpha: 0.08),
        border: Border.all(color: accent.withValues(alpha: 0.35)),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(card.text),
          if (card.actions.isNotEmpty) ...[
            const SizedBox(height: 6),
            Wrap(
              spacing: 8,
              children: [
                for (final action in card.actions)
                  OutlinedButton(
                    onPressed: action.onClick,
                    child: Text(
                      action.label,
                      style: action.code
                          ? const TextStyle(fontFamily: 'monospace')
                          : null,
                    ),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

class TipCard extends StatelessWidget {
  const TipCard({
    super.key,
    required this.tip,
    this.agentName = bindingDefaultAgentName,
    this.onDismiss,
  });

  final TipDef tip;
  final String agentName;
  final VoidCallback? onDismiss;

  @override
  Widget build(BuildContext context) => NoticeCard(
    card: ChatEventCard(
      text: tipText(tip, agentName: agentName),
      tone: ChatEventCardTone.gold,
      actions: [
        if (onDismiss != null)
          ChatEventCardAction(
            label: t('ide.common.dismiss', defaultValue: 'Dismiss'),
            onClick: onDismiss,
          ),
      ],
    ),
  );
}

class HelpCard extends StatelessWidget {
  const HelpCard({
    super.key,
    this.agentName = bindingDefaultAgentName,
    this.productName = bindingDefaultProductName,
  });

  final String agentName;
  final String productName;

  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: const EdgeInsets.all(12),
      child: Text(
        buildHelpText(agentName: agentName, productName: productName),
      ),
    ),
  );
}

class SettingsCard extends StatelessWidget {
  const SettingsCard({
    super.key,
    required this.settings,
    this.sounds = defaultSoundsConfig,
    this.timestampsVisible = false,
    this.readOnly = false,
    this.onEditSetting,
  });

  final ChatProjectSettings settings;
  final Map<SoundEvent, SoundMode> sounds;
  final bool timestampsVisible;
  final bool readOnly;
  final ValueChanged<SettingMeta>? onEditSetting;

  @override
  Widget build(BuildContext context) {
    final rows = buildSettingsList(
      settings,
      sounds: sounds,
      timestampsVisible: timestampsVisible,
    );
    return Card(
      child: ListView.builder(
        shrinkWrap: true,
        itemCount: rows.length,
        itemBuilder: (context, index) {
          final row = rows[index];
          return ListTile(
            dense: true,
            title: Text(row.label),
            subtitle: Text(row.description),
            trailing: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(row.value),
                if (!readOnly &&
                    row.meta.editCommand != null &&
                    onEditSetting != null)
                  IconButton(
                    icon: const Icon(Icons.edit, size: 15),
                    onPressed: () => onEditSetting!(row.meta),
                  ),
              ],
            ),
          );
        },
      ),
    );
  }
}

class AutoCommitBadge extends StatelessWidget {
  const AutoCommitBadge({super.key, required this.state, this.onCommitNow});

  final AutoCommitState state;
  final VoidCallback? onCommitNow;

  @override
  Widget build(BuildContext context) {
    final countdown = isAutoCommitCountdownVisible(state)
        ? t(
            'ide.chat.autoCommitIn',
            values: {'seconds': state.remaining},
            defaultValue: 'Auto-commit in {{seconds}}s',
          )
        : t('ide.chat.commit', defaultValue: 'Commit');
    return FilledButton.tonal(onPressed: onCommitNow, child: Text(countdown));
  }
}

class ContextUsageIndicator extends StatelessWidget {
  const ContextUsageIndicator({super.key, required this.sample});
  final ContextUsageSample sample;

  @override
  Widget build(BuildContext context) {
    final pct = (sample.utilization * 100).round();
    return Tooltip(
      message:
          '${formatTokenTotal(sample.inputTokens)} / ${formatTokenTotal(sample.contextWindow)} ($pct%)',
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          SizedBox(
            width: 48,
            child: LinearProgressIndicator(value: sample.utilization),
          ),
          const SizedBox(width: 6),
          Text('$pct%'),
        ],
      ),
    );
  }
}

class UserAvatar extends StatelessWidget {
  const UserAvatar({super.key, this.avatar, this.size = 24});
  final String? avatar;
  final double size;

  @override
  Widget build(BuildContext context) {
    final safe = resolveUserAvatar(avatar);
    return CircleAvatar(
      radius: size / 2,
      child: safe != null
          ? Semantics(label: safe, child: const Icon(Icons.account_circle))
          : const Icon(Icons.person_outline, size: 16),
    );
  }
}

class ChatTimestamp extends StatelessWidget {
  const ChatTimestamp({super.key, required this.timestampMs, this.nowMs});

  final int timestampMs;
  final int? nowMs;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: formatChatFullTime(timestampMs),
    child: Text(
      formatChatRelativeTime(
        timestampMs,
        nowMs ?? DateTime.now().millisecondsSinceEpoch,
      ),
      style: Theme.of(context).textTheme.labelSmall,
    ),
  );
}

class ThinkingBlock extends StatefulWidget {
  const ThinkingBlock({super.key, required this.content, this.durationMs});

  final String content;
  final int? durationMs;

  @override
  State<ThinkingBlock> createState() => _ThinkingBlockState();
}

class _ThinkingBlockState extends State<ThinkingBlock> {
  bool _open = false;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      TextButton.icon(
        onPressed: () => setState(() => _open = !_open),
        icon: Icon(_open ? Icons.expand_less : Icons.expand_more, size: 16),
        label: Text(
          widget.durationMs != null
              ? formatThinkingDuration(widget.durationMs!)
              : t('ide.chat.thinking', defaultValue: 'Thinking'),
        ),
      ),
      if (_open)
        Padding(
          padding: const EdgeInsets.only(left: 12, bottom: 6),
          child: Text(widget.content),
        ),
    ],
  );
}

class VerificationBadge extends StatelessWidget {
  const VerificationBadge({super.key, required this.status, this.summary});

  final String status;
  final String? summary;

  @override
  Widget build(BuildContext context) {
    final passed = status == 'ok' || status == 'passed';
    return Chip(
      avatar: Icon(
        passed ? Icons.verified_outlined : Icons.error_outline,
        size: 16,
      ),
      label: Text(
        summary ??
            (passed
                ? t('ide.chat.verified', defaultValue: 'Verified')
                : t(
                    'ide.chat.verificationFailed',
                    defaultValue: 'Check failed',
                  )),
      ),
    );
  }
}

class StreamingIndicator extends StatelessWidget {
  const StreamingIndicator({super.key, this.label});
  final String? label;

  @override
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      const SizedBox(
        width: 14,
        height: 14,
        child: CircularProgressIndicator(strokeWidth: 2),
      ),
      const SizedBox(width: 8),
      Text(label ?? t('ide.chat.streaming', defaultValue: 'Working…')),
    ],
  );
}

// ---------------------------------------------------------------------------
// ChatPanel
// ---------------------------------------------------------------------------

class ChatPanel extends StatefulWidget {
  const ChatPanel({
    super.key,
    required this.chat,
    this.projectFiles = const [],
    this.commands = ideCommands,
    this.isViewer = false,
    this.userAvatar,
    this.timestamps,
    this.testsController,
    this.testsBarVisibility,
    this.dictation,
    this.autoCommit,
    this.contextUsage,
    this.onCommand,
    this.onOpenFile,
    this.onUndoToolCall,
  });

  final ChatBinding chat;
  final List<String> projectFiles;
  final List<CommandDef> commands;
  final bool isViewer;
  final String? userAvatar;
  final ChatTimestampsController? timestamps;
  final ChatTestsController? testsController;
  final TestsBarVisibilityController? testsBarVisibility;
  final ChatDictationController? dictation;
  final AutoCommitController? autoCommit;
  final ContextUsageSample? contextUsage;
  final void Function(String commandId, String args)? onCommand;
  final ValueChanged<String>? onOpenFile;
  final ValueChanged<String>? onUndoToolCall;

  @override
  State<ChatPanel> createState() => _ChatPanelState();
}

class _ChatPanelState extends State<ChatPanel> {
  final _input = TextEditingController();
  bool _showSlashMenu = false;
  bool _showMentionMenu = false;
  String _mentionQuery = '';
  bool _entryTipDismissed = false;

  void _onInputChanged(String text) {
    final trimmed = text.trimLeft();
    final slash = trimmed.startsWith('/') && !trimmed.contains(' ');
    final mentionMatch = RegExp(r'@([^\s@]*)$').firstMatch(text);
    setState(() {
      _showSlashMenu = slash;
      _showMentionMenu = !slash && mentionMatch != null;
      _mentionQuery = mentionMatch?.group(1) ?? '';
    });
  }

  Future<void> _submit() async {
    final route = routeComposerSubmit(_input.text, commands: widget.commands);
    if (route.kind == ComposerSubmitKind.empty) return;
    _input.clear();
    setState(() {
      _showSlashMenu = false;
      _showMentionMenu = false;
    });
    if (route.kind == ComposerSubmitKind.slashCommand &&
        route.commandId != null) {
      if (widget.onCommand != null) {
        widget.onCommand!(route.commandId!, route.args);
        return;
      }
      if (route.commandId == 'clear') {
        await widget.chat.clearHistory();
        return;
      }
      if (route.commandId == 'plan') {
        widget.chat.setMode(widget.chat.mode == 'plan' ? 'execute' : 'plan');
        return;
      }
      if (route.commandId == 'timestamps' && widget.timestamps != null) {
        final action = parseTimestampsCommand(route.text);
        if (action == TimestampsCommandAction.on) {
          widget.timestamps!.setVisible(true);
        } else if (action == TimestampsCommandAction.off) {
          widget.timestamps!.setVisible(false);
        } else if (action == TimestampsCommandAction.toggle) {
          widget.timestamps!.toggle();
        }
        return;
      }
    }
    await widget.chat.send(ChatTurn(route.text));
  }

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final listenables = <Listenable>[
      widget.chat,
      if (widget.timestamps != null) widget.timestamps!,
      if (widget.testsBarVisibility != null) widget.testsBarVisibility!,
      if (widget.dictation != null) widget.dictation!,
      if (widget.autoCommit != null) widget.autoCommit!,
    ];
    return ListenableBuilder(
      listenable: Listenable.merge(listenables),
      builder: (context, _) {
        final timeline = ChatTimeline(
          widget.chat.messages,
          systemCard: (event, id, ts) => event,
          error: widget.chat.error,
          errorMeta: widget.chat.errorMeta,
        );
        final slots = [
          for (final entry in timeline.entries)
            if (entry.stamp case final s?)
              ChatTimestampSlot(
                id: s.id,
                timestamp: s.timestamp,
                alwaysShown: s.alwaysShown,
              ),
        ];
        final shownStamps = planChatTimestamps(
          slots,
          visible: widget.timestamps?.visible ?? false,
          nowMs: DateTime.now().millisecondsSinceEpoch,
        );
        final slashSuggestions = _showSlashMenu
            ? filterCommandMenu(
                _input.text,
                commands: widget.commands,
                isViewer: widget.isViewer,
              )
            : const <CommandDef>[];
        final fileSuggestions = _showMentionMenu
            ? rankFileMentionEntries(widget.projectFiles, _mentionQuery)
            : const <String>[];

        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (widget.contextUsage != null || widget.autoCommit != null)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                child: Row(
                  children: [
                    if (widget.contextUsage != null)
                      ContextUsageIndicator(sample: widget.contextUsage!),
                    const Spacer(),
                    if (widget.autoCommit != null)
                      AutoCommitBadge(state: widget.autoCommit!.state),
                  ],
                ),
              ),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.all(10),
                children: [
                  if (timeline.entries.isEmpty && !_entryTipDismissed)
                    TipCard(
                      tip: widget.isViewer ? viewerTip : entryTip,
                      onDismiss: () =>
                          setState(() => _entryTipDismissed = true),
                    ),
                  for (final entry in timeline.entries)
                    if (entry.message case final msg?)
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 4),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Row(
                              children: [
                                if (msg.role == 'user')
                                  UserAvatar(avatar: widget.userAvatar),
                                if (msg.role == 'user')
                                  const SizedBox(width: 6),
                                Text(
                                  msg.role,
                                  style: Theme.of(context)
                                      .textTheme
                                      .labelMedium,
                                ),
                                const Spacer(),
                                if (shownStamps.contains(msg.id))
                                  ChatTimestamp(timestampMs: msg.timestamp),
                              ],
                            ),
                            if (msg.content.isNotEmpty)
                              Padding(
                                padding: const EdgeInsets.only(top: 4),
                                child: Text(msg.content),
                              ),
                            for (final tc in msg.toolCalls)
                              ToolCallCard(
                                toolCall: tc,
                                onOpenFile: widget.onOpenFile,
                                onUndo:
                                    widget.onUndoToolCall != null &&
                                        tc['id'] is String
                                    ? () => widget.onUndoToolCall!(
                                        tc['id'] as String,
                                      )
                                    : null,
                              ),
                          ],
                        ),
                      )
                    else if (entry.card case final card?)
                      if (cardEventToSystemCard(card.data) case final sys?)
                        NoticeCard(card: sys),
                  if (widget.chat.isLoading)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 6),
                      child: StreamingIndicator(label: widget.chat.statusLabel),
                    ),
                  if (widget.chat.error != null)
                    NoticeCard(
                      card: ChatEventCard(
                        text: widget.chat.error!,
                        tone: ChatEventCardTone.upgrade,
                        critical: true,
                      ),
                    ),
                ],
              ),
            ),
            if (widget.testsController != null &&
                (widget.testsBarVisibility?.visible ?? true))
              TestStatusBar(controller: widget.testsController!),
            if (slashSuggestions.isNotEmpty)
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 160),
                child: ListView.builder(
                  shrinkWrap: true,
                  itemCount: slashSuggestions.length,
                  itemBuilder: (context, i) {
                    final cmd = slashSuggestions[i];
                    return ListTile(
                      dense: true,
                      title: Text(cmd.label),
                      subtitle: Text(cmd.description),
                      onTap: () {
                        _input.text = '${cmd.label} ';
                        setState(() => _showSlashMenu = false);
                      },
                    );
                  },
                ),
              ),
            if (fileSuggestions.isNotEmpty)
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 140),
                child: ListView.builder(
                  shrinkWrap: true,
                  itemCount: fileSuggestions.length,
                  itemBuilder: (context, i) {
                    final path = fileSuggestions[i];
                    return ListTile(
                      dense: true,
                      title: Text(path),
                      onTap: () {
                        _input.text = _input.text.replaceFirst(
                          RegExp(r'@[^\s@]*$'),
                          '@$path ',
                        );
                        setState(() => _showMentionMenu = false);
                      },
                    );
                  },
                ),
              ),
            Padding(
              padding: const EdgeInsets.all(8),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _input,
                      onChanged: _onInputChanged,
                      onSubmitted: (_) => unawaited(_submit()),
                      decoration: InputDecoration(
                        hintText: t(
                          'ide.chat.placeholder',
                          defaultValue:
                              'Ask anything, / for commands, @ for files…',
                        ),
                      ),
                    ),
                  ),
                  if (widget.dictation != null)
                    IconButton(
                      tooltip: t('ide.chat.dictate', defaultValue: 'Dictate'),
                      icon: Icon(
                        widget.dictation!.isListening
                            ? Icons.mic
                            : Icons.mic_none,
                      ),
                      onPressed: widget.dictation!.toggle,
                    ),
                  IconButton(
                    tooltip: widget.chat.isLoading
                        ? t('ide.chat.stop', defaultValue: 'Stop')
                        : t('ide.chat.send', defaultValue: 'Send'),
                    icon: Icon(widget.chat.isLoading ? Icons.stop : Icons.send),
                    onPressed: widget.chat.isLoading
                        ? widget.chat.abort
                        : () => unawaited(_submit()),
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }
}
