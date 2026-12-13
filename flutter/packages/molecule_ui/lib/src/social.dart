import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum PresenceStatus { online, away, busy, offline }

class PresenceDot extends StatelessWidget {
  const PresenceDot(this.status, {super.key, this.size, this.semanticLabel});
  final PresenceStatus status;
  final double? size;
  final String? semanticLabel;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Icon(
      Icons.circle,
      size: size ?? theme.smallGap + theme.dotOffset,
      color: theme.tone(
        context,
        const ['success', 'warning', 'error', 'textSecondary'][status.index],
      ),
      semanticLabel:
          semanticLabel ??
          t(
            'presenceIndicator.status.${status.name}',
            defaultValue: status.name,
          ),
    );
  }
}

class AvatarWithPresence extends StatelessWidget {
  const AvatarWithPresence({
    super.key,
    required this.child,
    this.status,
    this.corner = Alignment.bottomRight,
    this.dotSize,
  });
  final Widget child;
  final PresenceStatus? status;
  final AlignmentGeometry corner;
  final double? dotSize;
  @override
  Widget build(BuildContext context) => Stack(
    alignment: corner,
    children: [
      child,
      if (status != null) PresenceDot(status!, size: dotSize),
    ],
  );
}

class TypingIndicator extends StatefulWidget {
  const TypingIndicator({
    super.key,
    this.visible = true,
    this.dotSize,
    this.duration = const Duration(milliseconds: 1200),
    this.semanticLabel,
  });
  final bool visible;
  final double? dotSize;
  final Duration duration;
  final String? semanticLabel;
  @override
  State<TypingIndicator> createState() => _TypingState();
}

class _TypingState extends State<TypingIndicator>
    with SingleTickerProviderStateMixin {
  late final _animation = AnimationController(vsync: this);
  void _sync() {
    _animation.stop();
    if (widget.visible &&
        !MediaQuery.disableAnimationsOf(context) &&
        widget.duration > Duration.zero)
      _animation.repeat(period: widget.duration);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _sync();
  }

  @override
  void didUpdateWidget(TypingIndicator oldWidget) {
    super.didUpdateWidget(oldWidget);
    _sync();
  }

  @override
  void dispose() {
    _animation.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.visible) return const SizedBox.shrink();
    final theme = MoleculeTheme.of(context);
    return Semantics(
      liveRegion: true,
      label:
          widget.semanticLabel ??
          t('typingIndicator.aria.label', defaultValue: 'Typing…'),
      child: AnimatedBuilder(
        animation: _animation,
        builder: (context, _) => Row(
          mainAxisSize: MainAxisSize.min,
          spacing: theme.badgeOffset,
          children: [
            for (var i = 0; i < 3; i++)
              Opacity(
                opacity: _animation.isAnimating
                    ? 0.65 +
                          0.35 *
                              math.cos(2 * math.pi * (_animation.value - i / 3))
                    : 1,
                child: Icon(
                  Icons.circle,
                  size: widget.dotSize ?? theme.smallGap - theme.dotOffset,
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class EmojiReaction {
  const EmojiReaction(this.emoji, this.count, {this.reactedByMe = false});
  final String emoji;
  final int count;
  final bool reactedByMe;
}

class EmojiReactions extends StatelessWidget {
  const EmojiReactions(
    this.reactions, {
    super.key,
    this.onToggle,
    this.onAdd,
    this.quickPicks = const ['👍', '❤️', '🎉', '😄', '😢', '🙏'],
    this.tooltip,
  });
  final List<EmojiReaction> reactions;
  final ValueChanged<String>? onToggle, onAdd;
  final List<String> quickPicks;
  final String? Function(EmojiReaction)? tooltip;
  @override
  Widget build(BuildContext context) => Wrap(
    crossAxisAlignment: WrapCrossAlignment.center,
    spacing: MoleculeTheme.of(context).smallGap,
    children: [
      for (final r in reactions)
        FilterChip(
          label: Text('${r.emoji} ${r.count}'),
          tooltip:
              tooltip?.call(r) ??
              t(
                'reactions.count',
                values: {'count': r.count},
                defaultValue: '{{count}} reactions',
              ),
          selected: r.reactedByMe,
          onSelected: onToggle == null ? null : (_) => onToggle!(r.emoji),
        ),
      if (onAdd != null && quickPicks.isNotEmpty)
        PopupMenuButton<String>(
          icon: const Icon(Icons.add_reaction_outlined),
          tooltip: t('reactions.add', defaultValue: 'Add reaction'),
          onSelected: onAdd,
          itemBuilder: (_) => [
            for (final emoji in quickPicks)
              PopupMenuItem(value: emoji, child: Text(emoji)),
          ],
        ),
    ],
  );
}

enum Vote { down, none, up }

class VoteCluster extends StatefulWidget {
  const VoteCluster({
    super.key,
    required this.score,
    required this.onVote,
    this.myVote,
    this.defaultVote = Vote.none,
    this.disabled = false,
    this.direction = Axis.vertical,
    this.semanticLabel,
  });
  final int score;
  final ValueChanged<Vote> onVote;
  final Vote? myVote;
  final Vote defaultVote;
  final bool disabled;
  final Axis direction;
  final String? semanticLabel;
  @override
  State<VoteCluster> createState() => _VoteState();
}

class _VoteState extends State<VoteCluster> {
  late Vote internal = widget.defaultVote;
  Widget _button(Vote vote) {
    final up = vote == Vote.up, selected = (widget.myVote ?? internal) == vote;
    final label = up
        ? (selected
              ? t('vote-cluster.removeUpvote', defaultValue: 'Remove upvote')
              : t('vote-cluster.upvote', defaultValue: 'Upvote'))
        : (selected
              ? t(
                  'vote-cluster.removeDownvote',
                  defaultValue: 'Remove downvote',
                )
              : t('vote-cluster.downvote', defaultValue: 'Downvote'));
    return IconButton(
      isSelected: selected,
      tooltip: label,
      icon: Icon(up ? Icons.arrow_upward : Icons.arrow_downward),
      onPressed: widget.disabled
          ? null
          : () {
              final next = selected ? Vote.none : vote;
              if (widget.myVote == null) setState(() => internal = next);
              widget.onVote(next);
            },
    );
  }

  @override
  Widget build(BuildContext context) {
    final values = {'score': widget.score};
    return Semantics(
      container: true,
      label:
          widget.semanticLabel ??
          t(
            'vote-cluster.group',
            values: values,
            defaultValue: 'Vote cluster, current score {{score}}',
          ),
      child: Flex(
        direction: widget.direction,
        mainAxisSize: MainAxisSize.min,
        children: [
          _button(Vote.up),
          Text(
            '${widget.score}',
            semanticsLabel: t(
              'vote-cluster.score',
              values: values,
              defaultValue: 'Score: {{score}}',
            ),
          ),
          _button(Vote.down),
        ],
      ),
    );
  }
}
