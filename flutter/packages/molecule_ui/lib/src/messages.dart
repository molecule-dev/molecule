import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'social.dart';

String _initials(String name) => name
    .trim()
    .split(RegExp(r'\s+'))
    .where((s) => s.isNotEmpty)
    .take(2)
    .map((s) => s.characters.first)
    .join()
    .toUpperCase();

class MessagePreview extends StatelessWidget {
  const MessagePreview({
    super.key,
    required this.name,
    required this.preview,
    required this.timestamp,
    this.unread = 0,
    this.presence,
    this.active = false,
    this.channelIcon,
    this.initials,
    this.to,
    this.onTap,
    this.unreadLabel,
  });
  final String name;
  final Widget preview, timestamp;
  final int unread;
  final PresenceStatus? presence;
  final bool active;
  final Widget? channelIcon;
  final String? initials, to, unreadLabel;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) => ListTile(
    selected: active,
    onTap:
        onTap ?? (to == null ? null : () => Navigator.pushNamed(context, to!)),
    leading: AvatarWithPresence(
      status: presence,
      child: CircleAvatar(child: Text(initials ?? _initials(name))),
    ),
    title: Row(
      children: [
        Expanded(
          child: Text(
            name,
            overflow: TextOverflow.ellipsis,
            style: unread > 0 ? Theme.of(context).textTheme.titleMedium : null,
          ),
        ),
        ?channelIcon,
      ],
    ),
    subtitle: preview,
    trailing: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        timestamp,
        if (unread > 0)
          Badge(
            label: Text(
              '$unread',
              semanticsLabel:
                  unreadLabel ??
                  t(
                    'messages.unread',
                    values: {'count': unread},
                    defaultValue: '{{count}} unread',
                  ),
            ),
          ),
      ],
    ),
  );
}

class MessageAuthor {
  const MessageAuthor(this.id, this.name, {this.avatar});
  final String id, name;
  final ImageProvider? avatar;
}

class MessageData {
  const MessageData(
    this.id, {
    required this.author,
    required this.body,
    required this.timestamp,
    this.attachments,
    this.reactions,
    this.thread,
  });
  final String id;
  final MessageAuthor author;
  final Widget body, timestamp;
  final Widget? attachments, reactions, thread;
}

class MessageAttachment {
  const MessageAttachment(
    this.id,
    this.name, {
    this.size,
    this.action,
    this.icon,
  });
  final String id, name;
  final String? size;
  final Widget? action, icon;
}

class MessageAttachments extends StatelessWidget {
  const MessageAttachments(this.attachments, {super.key});
  final List<MessageAttachment> attachments;
  @override
  Widget build(BuildContext context) => Column(
    children: [
      for (final a in attachments)
        Row(
          key: ValueKey(a.id),
          spacing: MoleculeTheme.of(context).smallGap,
          children: [
            ?a.icon,
            Expanded(child: Text(a.name)),
            if (a.size != null) Text(a.size!),
            ?a.action,
          ],
        ),
    ],
  );
}

class MessageReactions extends StatelessWidget {
  const MessageReactions(
    this.reactions, {
    super.key,
    this.onAdd,
    this.onToggle,
  });
  final List<EmojiReaction> reactions;
  final VoidCallback? onAdd;
  final ValueChanged<String>? onToggle;
  @override
  Widget build(BuildContext context) => Wrap(
    children: [
      EmojiReactions(reactions, onToggle: onToggle),
      if (onAdd != null)
        IconButton(
          icon: const Icon(Icons.add_reaction_outlined),
          tooltip: t('reactions.add', defaultValue: 'Add reaction'),
          onPressed: onAdd,
        ),
    ],
  );
}

class ThreadIndicator extends StatelessWidget {
  const ThreadIndicator(
    this.replyCount, {
    super.key,
    this.lastReplyAt,
    this.onOpen,
  });
  final int replyCount;
  final Widget? lastReplyAt;
  final VoidCallback? onOpen;
  @override
  Widget build(BuildContext context) => TextButton(
    onPressed: onOpen,
    child: Wrap(
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        Text(
          t(
            'thread.replies',
            count: replyCount,
            values: {'count': replyCount},
            pluralDefaults: const {
              'one': '{{count}} reply',
              'other': '{{count}} replies',
            },
            defaultValue: replyCount == 1
                ? '{{count}} reply'
                : '{{count}} replies',
          ),
        ),
        ?lastReplyAt,
      ],
    ),
  );
}

class MessageMeta extends StatelessWidget {
  const MessageMeta(this.author, this.timestamp, {super.key});
  final Widget author, timestamp;
  @override
  Widget build(BuildContext context) => Wrap(
    spacing: MoleculeTheme.of(context).smallGap,
    children: [
      DefaultTextStyle(
        style: Theme.of(context).textTheme.titleSmall!,
        child: author,
      ),
      timestamp,
    ],
  );
}

class MessageBubble extends StatelessWidget {
  const MessageBubble(
    this.message, {
    super.key,
    this.isSelf = false,
    this.showMeta = true,
  });
  final MessageData message;
  final bool isSelf, showMeta;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context), author = message.author;
    final direction = Directionality.of(context);
    return Row(
      textDirection: isSelf
          ? direction == TextDirection.ltr
                ? TextDirection.rtl
                : TextDirection.ltr
          : direction,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        CircleAvatar(
          foregroundImage: author.avatar,
          child: Text(_initials(author.name)),
        ),
        Expanded(
          child: Column(
            crossAxisAlignment: isSelf
                ? CrossAxisAlignment.end
                : CrossAxisAlignment.start,
            spacing: theme.smallGap,
            children: [
              if (showMeta) MessageMeta(Text(author.name), message.timestamp),
              Material(
                color: isSelf
                    ? Theme.of(context).colorScheme.primaryContainer
                    : Theme.of(context).colorScheme.surfaceContainer,
                borderRadius: BorderRadius.circular(theme.radius),
                child: Padding(
                  padding: EdgeInsets.all(theme.smallGap),
                  child: message.body,
                ),
              ),
              ?message.attachments,
              ?message.reactions,
              ?message.thread,
            ],
          ),
        ),
      ],
    );
  }
}

class MessageList extends StatelessWidget {
  const MessageList(
    this.messages, {
    super.key,
    this.selfAuthorId,
    this.dateSeparator,
    this.emptyState,
  });
  final List<MessageData> messages;
  final String? selfAuthorId;
  final Widget? Function(MessageData, int)? dateSeparator;
  final Widget? emptyState;
  @override
  Widget build(BuildContext context) => messages.isEmpty
      ? emptyState ?? const SizedBox.shrink()
      : ListView.builder(
          shrinkWrap: true,
          itemCount: messages.length,
          itemBuilder: (context, index) {
            final m = messages[index];
            return Column(
              key: ValueKey(m.id),
              spacing: MoleculeTheme.of(context).smallGap,
              children: [
                ?dateSeparator?.call(m, index),
                MessageBubble(m, isSelf: m.author.id == selfAuthorId),
              ],
            );
          },
        );
}

class MessageComposer extends StatefulWidget {
  const MessageComposer({
    super.key,
    required this.onSubmit,
    this.placeholder,
    this.submitOnEnter = true,
    this.disabled = false,
    this.leading,
    this.trailing,
  });
  final ValueChanged<String> onSubmit;
  final String? placeholder;
  final bool submitOnEnter, disabled;
  final Widget? leading, trailing;
  @override
  State<MessageComposer> createState() => _ComposerState();
}

class _ComposerState extends State<MessageComposer> {
  final controller = TextEditingController();
  void submit() {
    final message = controller.text.trim();
    if (widget.disabled ||
        message.isEmpty ||
        !controller.value.composing.isCollapsed)
      return;
    widget.onSubmit(message);
    controller.clear();
  }

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => CallbackShortcuts(
    bindings: {
      if (widget.submitOnEnter) ...{
        const SingleActivator(LogicalKeyboardKey.enter, control: true): submit,
        const SingleActivator(LogicalKeyboardKey.enter, meta: true): submit,
      },
    },
    child: Row(
      children: [
        ?widget.leading,
        Expanded(
          child: TextField(
            controller: controller,
            enabled: !widget.disabled,
            maxLines: null,
            decoration: InputDecoration(
              hintText:
                  widget.placeholder ??
                  t('composer.placeholder', defaultValue: 'Write a message…'),
            ),
          ),
        ),
        ?widget.trailing,
        ValueListenableBuilder(
          valueListenable: controller,
          builder: (_, value, _) => TextButton(
            onPressed: widget.disabled || value.text.trim().isEmpty
                ? null
                : submit,
            child: Text(t('composer.send', defaultValue: 'Send')),
          ),
        ),
      ],
    ),
  );
}
