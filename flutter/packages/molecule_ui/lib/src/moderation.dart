import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum ModerationKind { post, comment, image, message, profile }

enum ModerationSeverity { low, medium, high }

enum ModerationAction { approve, reject, escalate, mute }

class ModerationItem {
  const ModerationItem({
    required this.id,
    required this.kind,
    required this.preview,
    required this.reason,
    required this.reportedAt,
    this.reportedBy,
    this.severity,
  });
  final String id;
  final ModerationKind kind;
  final Widget preview, reason, reportedAt;
  final Widget? reportedBy;
  final ModerationSeverity? severity;
}

class ModerationQueue extends StatefulWidget {
  const ModerationQueue({
    super.key,
    required this.items,
    required this.onApprove,
    required this.onReject,
    this.onEscalate,
    this.onMute,
    this.onBulkAction,
    this.loading = false,
    this.emptyState,
  });
  final List<ModerationItem> items;
  final ValueChanged<String> onApprove, onReject;
  final ValueChanged<String>? onEscalate, onMute;
  final void Function(ModerationAction, List<String>)? onBulkAction;
  final bool loading;
  final Widget? emptyState;
  @override
  State<ModerationQueue> createState() => _ModerationQueueState();
}

class _ModerationQueueState extends State<ModerationQueue> {
  final selected = <String>{};
  String label(String key, String fallback) =>
      t('moderationQueue.$key', defaultValue: fallback);
  String named(String prefix, Enum item) => label(
    '$prefix.${item.name}',
    item.name[0].toUpperCase() + item.name.substring(1),
  );
  Map<ModerationAction, ValueChanged<String>> get actions => {
    ModerationAction.approve: widget.onApprove,
    ModerationAction.reject: widget.onReject,
    ModerationAction.escalate: ?widget.onEscalate,
    ModerationAction.mute: ?widget.onMute,
  };
  Widget toolbar(Set<String> ids) {
    final visible = selected.where(ids.contains).toList();
    final all = visible.length == ids.length;
    return Semantics(
      container: true,
      label: label('aria.bulkToolbar', 'Bulk moderation actions'),
      child: Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Checkbox(
            tristate: true,
            value: visible.isEmpty
                ? false
                : all
                ? true
                : null,
            semanticLabel: label('aria.selectAll', 'Select all'),
            onChanged: (_) => setState(() {
              selected.clear();
              if (!all) selected.addAll(ids);
            }),
          ),
          Text(
            visible.isEmpty
                ? label('selectAll', 'Select all')
                : t(
                    'moderationQueue.selectedCount',
                    values: {'count': visible.length},
                    defaultValue: '{{count}} selected',
                  ),
          ),
          if (widget.onBulkAction != null)
            for (final action in actions.keys)
              TextButton(
                onPressed: visible.isEmpty
                    ? null
                    : () {
                        widget.onBulkAction!(action, visible);
                        if (mounted) setState(selected.clear);
                      },
                child: Text(named('bulk', action)),
              ),
        ],
      ),
    );
  }

  Widget itemView(ModerationItem item) {
    final colors = Theme.of(context).colorScheme,
        tokens = MoleculeTheme.of(context);
    return Card(
      key: ValueKey(item.id),
      child: Padding(
        padding: EdgeInsets.all(tokens.smallGap),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Wrap(
              spacing: tokens.smallGap,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Checkbox(
                  value: selected.contains(item.id),
                  semanticLabel: label('aria.selectRow', 'Select item'),
                  onChanged: (v) => setState(() {
                    if (v == true) {
                      selected.add(item.id);
                    } else {
                      selected.remove(item.id);
                    }
                  }),
                ),
                Icon(switch (item.kind) {
                  ModerationKind.post => Icons.article,
                  ModerationKind.comment => Icons.comment,
                  ModerationKind.profile => Icons.person,
                  ModerationKind.message => Icons.mail,
                  ModerationKind.image => Icons.image,
                }),
                Text(named('kind', item.kind)),
                if (item.severity case final severity?)
                  Chip(
                    backgroundColor: switch (severity) {
                      ModerationSeverity.low => colors.primaryContainer,
                      ModerationSeverity.medium => colors.tertiaryContainer,
                      ModerationSeverity.high => colors.errorContainer,
                    },
                    label: Text(named('severity', severity)),
                  ),
                if (item.reportedBy != null)
                  Text(label('reportedBy', 'Reported by')),
                ?item.reportedBy,
                item.reportedAt,
              ],
            ),
            item.preview,
            Wrap(
              spacing: tokens.smallGap,
              children: [Text(label('reason', 'Reason')), item.reason],
            ),
            Wrap(
              children: [
                for (final entry in actions.entries)
                  TextButton(
                    onPressed: () => entry.value(item.id),
                    child: Text(
                      named('action', entry.key),
                      semanticsLabel: named('aria', entry.key),
                    ),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      if (widget.loading)
        return Semantics(
          liveRegion: true,
          child: Text(label('loading', 'Loading moderation queue…')),
        );
      if (widget.items.isEmpty)
        return widget.emptyState ??
            Text(label('empty', 'No items awaiting moderation.'));
      return Semantics(
        container: true,
        label: label('aria.region', 'Moderation queue'),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            toolbar(widget.items.map((item) => item.id).toSet()),
            for (final item in widget.items) itemView(item),
          ],
        ),
      );
    },
  );
}
