import 'package:intl/intl.dart' show NumberFormat;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

Widget _group(BuildContext context, List<Widget> children) => Wrap(
  spacing: MoleculeTheme.of(context).smallGap,
  crossAxisAlignment: WrapCrossAlignment.center,
  children: children,
);

class ListItemRow extends StatelessWidget {
  const ListItemRow({
    super.key,
    required this.title,
    this.subtitle,
    this.metadata,
    this.leading,
    this.toggle,
    this.actions,
    this.onClick,
    this.selected = false,
    this.disabled = false,
    this.compact = false,
  });
  final Widget title;
  final Widget? subtitle, metadata, leading, toggle, actions;
  final VoidCallback? onClick;
  final bool selected, disabled, compact;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context), styles = Theme.of(context);
    return Semantics(
      selected: selected,
      child: Material(
        color: selected
            ? styles.colorScheme.secondaryContainer
            : styles.colorScheme.surface,
        child: InkWell(
          onTap: disabled ? null : onClick,
          child: Padding(
            padding: EdgeInsets.all(compact ? theme.smallGap : theme.gap),
            child: Row(
              spacing: theme.smallGap,
              children: [
                ?leading,
                Expanded(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      DefaultTextStyle.merge(
                        style: styles.textTheme.titleMedium?.copyWith(
                          color: disabled
                              ? styles.disabledColor
                              : styles.colorScheme.onSurface,
                        ),
                        child: title,
                      ),
                      ?subtitle,
                      if (metadata != null)
                        DefaultTextStyle.merge(
                          style: styles.textTheme.bodySmall,
                          child: metadata!,
                        ),
                    ],
                  ),
                ),
                ?toggle,
                ?actions,
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class InboxRow extends StatelessWidget {
  const InboxRow({
    super.key,
    required this.sender,
    required this.subject,
    this.senderAvatar,
    this.preview,
    this.timestamp,
    this.unread = false,
    this.starred = false,
    this.hasAttachment = false,
    this.labels,
    this.selectionSlot,
    this.onClick,
    this.onToggleStar,
  });
  final Widget sender, subject;
  final ImageProvider? senderAvatar;
  final Widget? preview, timestamp, labels, selectionSlot;
  final bool unread, starred, hasAttachment;
  final VoidCallback? onClick, onToggleStar;
  @override
  Widget build(BuildContext context) {
    final display = sender is Text ? (sender as Text).data : null;
    final styles = Theme.of(context).textTheme;
    return ListItemRow(
      onClick: onClick,
      leading: _group(context, [
        ?selectionSlot,
        CircleAvatar(
          backgroundImage: senderAvatar,
          child: senderAvatar == null
              ? Text(
                  (display ?? t('inboxRow.sender', defaultValue: 'Sender'))
                      .characters
                      .take(1)
                      .toString(),
                )
              : null,
        ),
      ]),
      title: _group(context, [
        sender,
        DefaultTextStyle.merge(
          style: unread ? styles.titleMedium : styles.bodyMedium,
          child: subject,
        ),
        ?labels,
      ]),
      subtitle: preview,
      metadata: timestamp,
      actions: _group(context, [
        if (hasAttachment)
          Icon(
            Icons.attach_file,
            semanticLabel: t(
              'inboxRow.hasAttachment',
              defaultValue: 'Has attachment',
            ),
          ),
        if (onToggleStar != null)
          IconButton(
            tooltip: starred
                ? t('inboxRow.unstar', defaultValue: 'Unstar')
                : t('inboxRow.star', defaultValue: 'Star'),
            isSelected: starred,
            onPressed: onToggleStar,
            selectedIcon: const Icon(Icons.star),
            icon: const Icon(Icons.star_border),
          ),
      ]),
    );
  }
}

class ForumThreadRow extends StatelessWidget {
  const ForumThreadRow({
    super.key,
    required this.title,
    this.excerpt,
    this.voteScore,
    this.replyCount,
    this.viewCount,
    this.pinned = false,
    this.locked = false,
    this.author,
    this.createdAt,
    this.tags,
    this.voteControls,
    this.onClick,
  });
  final Widget title;
  final Widget? excerpt, author, createdAt, tags, voteControls;
  final int? voteScore, replyCount, viewCount;
  final bool pinned, locked;
  final VoidCallback? onClick;
  @override
  Widget build(BuildContext context) => ListItemRow(
    onClick: onClick,
    leading:
        voteControls ??
        (voteScore == null
            ? null
            : Text(
                '$voteScore ${t('forumThreadRow.label.votes', defaultValue: 'votes')}',
              )),
    title: _group(context, [
      if (pinned)
        Icon(
          Icons.push_pin,
          semanticLabel: t(
            'forumThreadRow.aria.pinned',
            defaultValue: 'Pinned',
          ),
        ),
      if (locked)
        Icon(
          Icons.lock,
          semanticLabel: t(
            'forumThreadRow.aria.locked',
            defaultValue: 'Locked',
          ),
        ),
      title,
      ?tags,
    ]),
    subtitle: excerpt,
    metadata: _group(context, [
      ?author,
      ?createdAt,
      if (replyCount != null)
        Text(
          t(
            'forumThreadRow.label.replies',
            count: replyCount,
            values: {'count': replyCount!},
            defaultValue: '{{count}} replies',
          ),
        ),
      if (viewCount != null)
        Text(
          t(
            'forumThreadRow.label.views',
            count: viewCount,
            values: {'count': viewCount!},
            defaultValue: '{{count}} views',
          ),
        ),
    ]),
  );
}

class AuditLogEntry {
  const AuditLogEntry({
    required this.id,
    required this.actor,
    required this.action,
    required this.timestamp,
    this.target,
    this.oldValue,
    this.newValue,
    this.environment,
    this.traceId,
  });
  final String id;
  final Widget actor, action, timestamp;
  final Widget? target, oldValue, newValue, environment, traceId;
}

class AuditLogRow extends StatelessWidget {
  const AuditLogRow({super.key, required this.entry, this.onClick});
  final AuditLogEntry entry;
  final VoidCallback? onClick;
  @override
  Widget build(BuildContext context) => ListItemRow(
    key: ValueKey(entry.id),
    onClick: onClick,
    title: _group(context, [
      entry.actor,
      entry.action,
      ?entry.target,
      ?entry.environment,
    ]),
    subtitle: entry.oldValue == null && entry.newValue == null
        ? null
        : _group(context, [
            ?entry.oldValue,
            if (entry.oldValue != null && entry.newValue != null)
              const Text('→'),
            ?entry.newValue,
          ]),
    metadata: _group(context, [entry.timestamp, ?entry.traceId]),
  );
}

class JobListingRow extends StatelessWidget {
  const JobListingRow({
    super.key,
    required this.title,
    this.company,
    this.location,
    this.type,
    this.salary,
    this.postedAt,
    this.leading,
    this.actions,
    this.tags,
    this.onClick,
  });
  final Widget title;
  final Widget? company,
      location,
      type,
      salary,
      postedAt,
      leading,
      actions,
      tags;
  final VoidCallback? onClick;
  @override
  Widget build(BuildContext context) => ListItemRow(
    title: title,
    onClick: onClick,
    leading: leading,
    actions: actions,
    subtitle: _group(context, [?company, ?location, ?type, ?salary]),
    metadata: _group(context, [?tags, ?postedAt]),
  );
}

class MedicationRow extends StatelessWidget {
  const MedicationRow({
    super.key,
    required this.name,
    this.dosage,
    this.form,
    this.color,
    this.instructions,
    this.prescriber,
    this.supplyDays,
    this.refills,
    this.actions,
  });
  final Widget name;
  final Widget? dosage, form, instructions, prescriber, actions;
  final Color? color;
  final int? supplyDays, refills;
  @override
  Widget build(BuildContext context) => ListItemRow(
    leading: Icon(Icons.medication, color: color),
    title: _group(context, [name, ?dosage, ?form]),
    subtitle: instructions,
    actions: actions,
    metadata: _group(context, [
      if (prescriber != null) ...[
        Text(t('medication.prescribedBy', defaultValue: 'Prescribed by')),
        prescriber!,
      ],
      if (supplyDays != null)
        Text(
          t(
            'medication.supplyDays',
            values: {'days': supplyDays!},
            defaultValue: '{{days}} day supply',
          ),
        ),
      if (refills != null)
        Text(
          t(
            'medication.refills',
            values: {'refills': refills!},
            defaultValue: '{{refills}} refills',
          ),
        ),
    ]),
  );
}

Widget _change(BuildContext context, num delta, Widget display) {
  final colors = Theme.of(context).colorScheme;
  return DefaultTextStyle.merge(
    style: Theme.of(context).textTheme.labelLarge?.copyWith(
      color: delta > 0
          ? colors.tertiary
          : delta < 0
          ? colors.error
          : colors.onSurfaceVariant,
    ),
    child: display,
  );
}

class ComparisonRow extends StatelessWidget {
  const ComparisonRow({
    super.key,
    required this.label,
    required this.current,
    this.previous,
    this.deltaPct,
    this.formatDelta,
    this.periodLabel,
  });
  final Widget label, current;
  final Widget? previous, periodLabel;
  final double? deltaPct;
  final Widget Function(double)? formatDelta;
  @override
  Widget build(BuildContext context) {
    final delta = deltaPct;
    return ListItemRow(
      title: label,
      subtitle: periodLabel,
      metadata: previous,
      actions: _group(context, [
        current,
        if (delta != null && delta.isFinite)
          _change(
            context,
            delta,
            formatDelta?.call(delta) ??
                Text(
                  '${delta > 0
                      ? '▲'
                      : delta < 0
                      ? '▼'
                      : '–'} ${delta.abs().toStringAsFixed(1)}%',
                ),
          ),
      ]),
    );
  }
}

class TickerRow extends StatelessWidget {
  const TickerRow({
    super.key,
    required this.symbol,
    required this.price,
    this.name,
    this.icon,
    this.changePct,
    this.changeDisplay,
    this.sparkline,
    this.meta,
    this.onClick,
  });
  final Widget symbol, price;
  final Widget? name, icon, changeDisplay, sparkline, meta;
  final double? changePct;
  final VoidCallback? onClick;
  @override
  Widget build(BuildContext context) {
    final delta = changePct?.isFinite == true ? changePct! : 0.0;
    final direction = delta > 0
        ? t('tickerRow.change.up', defaultValue: 'Up')
        : delta < 0
        ? t('tickerRow.change.down', defaultValue: 'Down')
        : t('tickerRow.change.flat', defaultValue: 'Unchanged');
    final formatter =
        NumberFormat.percentPattern(
            Localizations.localeOf(context).languageCode,
          )
          ..maximumFractionDigits = 2
          ..minimumFractionDigits = 2;
    return ListItemRow(
      title: symbol,
      leading: icon,
      subtitle: name,
      metadata: meta,
      onClick: onClick,
      actions: _group(context, [
        ?sparkline,
        price,
        if (changeDisplay != null || changePct?.isFinite == true)
          Semantics(
            label: direction,
            child: _change(
              context,
              delta,
              changeDisplay ?? Text(formatter.format(delta / 100)),
            ),
          ),
      ]),
    );
  }
}

class WikiPageHeader extends StatelessWidget {
  const WikiPageHeader({
    super.key,
    required this.title,
    this.breadcrumb,
    this.version,
    this.updatedAt,
    this.updatedBy,
    this.tags,
    this.onEdit,
    this.onHistory,
    this.extraActions,
  });
  final Widget title;
  final Widget? breadcrumb, version, updatedAt, updatedBy, tags, extraActions;
  final VoidCallback? onEdit, onHistory;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    mainAxisSize: MainAxisSize.min,
    children: [
      ?breadcrumb,
      _group(context, [
        Semantics(
          header: true,
          child: DefaultTextStyle.merge(
            style: Theme.of(context).textTheme.headlineSmall,
            child: title,
          ),
        ),
        ?version,
        if (onEdit != null)
          FilledButton(
            onPressed: onEdit,
            child: Text(t('wiki.edit', defaultValue: 'Edit')),
          ),
        if (onHistory != null)
          TextButton(
            onPressed: onHistory,
            child: Text(t('wiki.history', defaultValue: 'History')),
          ),
        ?extraActions,
      ]),
      _group(context, [
        if (updatedAt != null)
          Text(t('wiki.updatedAt', defaultValue: 'Updated')),
        ?updatedAt,
        ?updatedBy,
        ?tags,
      ]),
    ],
  );
}
