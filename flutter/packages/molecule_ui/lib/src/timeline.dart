import 'package:flutter/foundation.dart' show mergeSort;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum TimelineAccent { primary, success, warning, error, info, neutral }

class TimelineItem {
  const TimelineItem(
    this.id,
    this.date,
    this.title, {
    this.timestamp,
    this.marker,
    this.body,
    this.accent = TimelineAccent.neutral,
    this.metadata = const {},
  });
  final String id;
  final DateTime date;
  final Widget title;
  final Widget? timestamp, marker, body;
  final TimelineAccent accent;
  final Map<String, Object?> metadata;
}

const timelineBond = Bond<TimelineProvider>('timeline');

abstract interface class TimelineProvider {
  String get name;
  TimelineController createTimeline(
    List<TimelineItem> items, {
    bool alternate = false,
    ValueChanged<TimelineItem>? onItemClick,
  });
}

class DefaultTimeline implements TimelineProvider {
  const DefaultTimeline({this.sortByDate = true});
  final bool sortByDate;
  @override
  String get name => 'default';
  @override
  TimelineController createTimeline(
    List<TimelineItem> items, {
    bool alternate = false,
    ValueChanged<TimelineItem>? onItemClick,
  }) => TimelineController(
    items,
    sortByDate: sortByDate,
    alternate: alternate,
    onItemClick: onItemClick,
  );
}

class TimelineController extends ChangeNotifier {
  TimelineController(
    List<TimelineItem> items, {
    this.sortByDate = true,
    this.alternate = false,
    this.onItemClick,
  }) {
    setItems(items);
  }
  final bool sortByDate, alternate;
  final ValueChanged<TimelineItem>? onItemClick;
  final _items = <TimelineItem>[];
  List<TimelineItem> getItems() => List.unmodifiable(_items);
  void setItems(List<TimelineItem> items) {
    _items
      ..clear()
      ..addAll(items);
    if (sortByDate)
      mergeSort(_items, compare: (a, b) => a.date.compareTo(b.date));
    notifyListeners();
  }

  void addItem(TimelineItem item) {
    final i = sortByDate
        ? _items.indexWhere((s) => s.date.isAfter(item.date))
        : -1;
    _items.insert(i < 0 ? _items.length : i, item);
    notifyListeners();
  }

  bool removeItem(String id) {
    final i = _items.indexWhere((s) => s.id == id);
    if (i < 0) return false;
    _items.removeAt(i);
    notifyListeners();
    return true;
  }

  void destroy() => dispose();
  @override
  void dispose() {
    _items.clear();
    super.dispose();
  }
}

class TimelineRail extends StatelessWidget {
  const TimelineRail({
    super.key,
    this.marker,
    this.connector = true,
    this.accent = TimelineAccent.neutral,
  });
  final Widget? marker;
  final bool connector;
  final TimelineAccent accent;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final color = accent == TimelineAccent.neutral
        ? Theme.of(context).colorScheme.outline
        : theme.tone(context, accent.name);
    return Column(
      children: [
        marker ?? Icon(Icons.circle, color: color, size: theme.largeGap),
        if (connector) Expanded(child: VerticalDivider(color: color)),
      ],
    );
  }
}

class TimelineDate extends StatelessWidget {
  const TimelineDate(this.child, {super.key});
  final Widget child;
  @override
  Widget build(BuildContext context) => Semantics(
    header: true,
    child: Padding(
      padding: EdgeInsets.symmetric(
        vertical: MoleculeTheme.of(context).smallGap,
      ),
      child: child,
    ),
  );
}

class TimelineEvent extends StatelessWidget {
  const TimelineEvent(
    this.item, {
    super.key,
    this.isLast = false,
    this.end = false,
    this.onTap,
  });
  final TimelineItem item;
  final bool isLast, end;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final rail = TimelineRail(
      marker: item.marker,
      connector: !isLast,
      accent: item.accent,
    );
    final body = Expanded(
      child: InkWell(
        onTap: onTap,
        child: Padding(
          padding: EdgeInsets.only(bottom: theme.largeGap),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: end
                ? CrossAxisAlignment.end
                : CrossAxisAlignment.start,
            children: [
              item.timestamp ??
                  Text(
                    MaterialLocalizations.of(context)
                        .formatMediumDate(item.date),
                  ),
              DefaultTextStyle.merge(
                style: Theme.of(context).textTheme.titleMedium,
                child: item.title,
              ),
              ?item.body,
            ],
          ),
        ),
      ),
    );
    return IntrinsicHeight(
      child: Row(
        spacing: theme.smallGap,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: end ? [body, rail] : [rail, body],
      ),
    );
  }
}

class Timeline extends StatelessWidget {
  const Timeline({
    super.key,
    required this.controller,
    this.dateSeparator,
    this.emptyState,
  });
  final TimelineController controller;
  final Widget? Function(TimelineItem, TimelineItem?)? dateSeparator;
  final Widget? emptyState;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final items = controller.getItems();
      if (items.isEmpty) return emptyState ?? const SizedBox.shrink();
      return Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final (i, item) in items.indexed) ...[
            ?dateSeparator?.call(item, i == 0 ? null : items[i - 1]),
            TimelineEvent(
              item,
              isLast: i == items.length - 1,
              end: controller.alternate && i.isOdd,
              onTap: controller.onItemClick == null
                  ? null
                  : () => controller.onItemClick!(item),
            ),
          ],
        ],
      );
    },
  );
}
