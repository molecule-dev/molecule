import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum TesterRole { user, assistant, system }

class TesterMessage {
  const TesterMessage(this.id, this.role, this.content, {this.timestamp});
  final Object id;
  final TesterRole role;
  final String content;
  final String? timestamp;
}

class TesterBotOption {
  const TesterBotOption(this.id, {this.name});
  final String id;
  final String? name;
}

class ChatbotTester extends StatefulWidget {
  const ChatbotTester({
    super.key,
    required this.messages,
    required this.onSend,
    this.bots = const [],
    this.botId,
    this.onBotChange,
    this.botPickerLabel,
    this.error,
    this.emptyState,
    this.loading = false,
    this.inputPlaceholder,
    this.sendLabel,
    this.loadingLabel,
  });
  final List<TesterMessage> messages;
  final FutureOr<void> Function(String) onSend;
  final List<TesterBotOption> bots;
  final String? botId, inputPlaceholder, sendLabel, loadingLabel;
  final ValueChanged<String>? onBotChange;
  final Widget? botPickerLabel, error, emptyState;
  final bool loading;
  @override
  State<ChatbotTester> createState() => _ChatbotTesterState();
}

class _ChatbotTesterState extends State<ChatbotTester> {
  final input = TextEditingController();
  final scroll = ScrollController();
  @override
  void dispose() {
    input.dispose();
    scroll.dispose();
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    bottom();
  }

  @override
  void didUpdateWidget(ChatbotTester oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.messages.length != widget.messages.length ||
        oldWidget.loading != widget.loading ||
        (widget.messages.isNotEmpty &&
            widget.messages.last.content != oldWidget.messages.last.content))
      bottom();
  }

  void bottom() => WidgetsBinding.instance.addPostFrameCallback((_) {
    if (!mounted || !scroll.hasClients) return;
    scroll.animateTo(
      scroll.position.maxScrollExtent,
      duration: kThemeAnimationDuration,
      curve: Curves.easeOut,
    );
  });
  void newline() {
    final current = input.value;
    if (widget.loading || !current.composing.isCollapsed) return;
    final selection = current.selection.isValid
        ? current.selection
        : TextSelection.collapsed(offset: current.text.length);
    input.value = TextEditingValue(
      text: current.text.replaceRange(selection.start, selection.end, '\n'),
      selection: TextSelection.collapsed(offset: selection.start + 1),
    );
  }

  Future<void> send() async {
    final message = input.text.trim();
    if (widget.loading || message.isEmpty || !input.value.composing.isCollapsed)
      return;
    input.clear();
    await widget.onSend(message);
  }

  Widget bubble(TesterMessage message) {
    final user = message.role == TesterRole.user;
    final tokens = MoleculeTheme.of(context), theme = Theme.of(context);
    return Align(
      key: ValueKey(message.id),
      alignment: user
          ? AlignmentDirectional.centerEnd
          : AlignmentDirectional.centerStart,
      child: Card(
        color: user
            ? theme.colorScheme.primaryContainer
            : theme.colorScheme.surfaceContainer,
        child: Padding(
          padding: EdgeInsets.all(tokens.smallGap),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SelectableText(message.content),
              if (message.timestamp != null)
                Text(message.timestamp!, style: theme.textTheme.labelSmall),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => Column(
      children: [
        if (widget.bots.length > 1)
          InputDecorator(
            decoration: InputDecoration(
              label:
                  widget.botPickerLabel ??
                  Text(
                    t('chatbotTester.label.testBot', defaultValue: 'Test bot'),
                  ),
            ),
            child: DropdownButton<String>(
              isExpanded: true,
              value: widget.bots.any((b) => b.id == widget.botId)
                  ? widget.botId
                  : null,
              items: [
                for (final bot in widget.bots)
                  DropdownMenuItem(
                    value: bot.id,
                    child: Text(
                      bot.name?.isNotEmpty == true ? bot.name! : bot.id,
                    ),
                  ),
              ],
              onChanged: widget.onBotChange == null
                  ? null
                  : (id) {
                      if (id != null) widget.onBotChange!(id);
                    },
            ),
          ),
        Expanded(
          child:
              !widget.loading &&
                  widget.messages.isEmpty &&
                  widget.emptyState != null
              ? Center(child: widget.emptyState)
              : ListView(
                  controller: scroll,
                  children: [
                    ...widget.messages.map(bubble),
                    if (widget.loading)
                      Semantics(
                        liveRegion: true,
                        child: Text(
                          '...',
                          semanticsLabel:
                              widget.loadingLabel ??
                              t('common.loading', defaultValue: 'Loading...'),
                        ),
                      ),
                  ],
                ),
        ),
        if (widget.error != null)
          Semantics(
            container: true,
            liveRegion: true,
            child: DefaultTextStyle.merge(
              style: TextStyle(color: Theme.of(context).colorScheme.error),
              child: widget.error!,
            ),
          ),
        Row(
          children: [
            Expanded(
              child: CallbackShortcuts(
                bindings: {
                  const SingleActivator(LogicalKeyboardKey.enter): send,
                  const SingleActivator(LogicalKeyboardKey.enter, shift: true):
                      newline,
                  const SingleActivator(
                    LogicalKeyboardKey.numpadEnter,
                    shift: true,
                  ): newline,
                  const SingleActivator(LogicalKeyboardKey.numpadEnter): send,
                },
                child: TextField(
                  controller: input,
                  enabled: !widget.loading,
                  minLines: 1,
                  maxLines: 4,
                  textInputAction: TextInputAction.send,
                  onSubmitted: (_) => send(),
                  decoration: InputDecoration(
                    hintText:
                        widget.inputPlaceholder ??
                        t(
                          'chatbotTester.placeholder.message',
                          defaultValue: 'Type a message…',
                        ),
                  ),
                ),
              ),
            ),
            ValueListenableBuilder(
              valueListenable: input,
              builder: (context, value, _) => FilledButton(
                onPressed: widget.loading || value.text.trim().isEmpty
                    ? null
                    : send,
                child: Text(
                  widget.sendLabel ??
                      t('chatbotTester.label.send', defaultValue: 'Send'),
                ),
              ),
            ),
          ],
        ),
      ],
    ),
  );
}
