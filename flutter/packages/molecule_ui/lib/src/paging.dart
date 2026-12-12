import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'controls.dart' show Select;

class PaginationBar extends StatelessWidget {
  const PaginationBar({
    super.key,
    required this.page,
    required this.totalPages,
    required this.pageSize,
    required this.total,
    required this.onPageChange,
    this.onPageSizeChange,
    this.pageSizeOptions,
    this.showingKey = 'pagination.showing',
    this.showingDefault = 'Showing {{start}} to {{end}} of {{total}} items',
  });
  final int page, totalPages, pageSize, total;
  final ValueChanged<int> onPageChange;
  final ValueChanged<int>? onPageSizeChange;
  final List<int>? pageSizeOptions;
  final String showingKey, showingDefault;

  List<int?> get window => totalPages <= 5
      ? [for (int i = 1; i <= totalPages; i++) i]
      : [
          1,
          if (page > 3) null,
          for (
            int i = math.max(2, page - 1);
            i <= math.min(totalPages - 1, page + 1);
            i++
          )
            i,
          if (page < totalPages - 2) null,
          totalPages,
        ];
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => Wrap(
      spacing: MoleculeTheme.of(context).gap,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text(
          t(
            showingKey,
            defaultValue: showingDefault,
            values: {
              'start': total == 0 ? 0 : (page - 1) * pageSize + 1,
              'end': math.min(total, page * pageSize),
              'total': MaterialLocalizations.of(context).formatDecimal(total),
            },
          ),
        ),
        IconButton(
          tooltip: t('pagination.previous', defaultValue: 'Previous page'),
          icon: const Icon(Icons.chevron_left),
          onPressed: page <= 1 ? null : () => onPageChange(page - 1),
        ),
        for (final number in window)
          if (number == null)
            Text(t('ui.icon.ellipsis', defaultValue: '…'))
          else
            Semantics(
              selected: number == page,
              child: number == page
                  ? FilledButton(
                      onPressed: () => onPageChange(number),
                      child: Text('$number'),
                    )
                  : TextButton(
                      onPressed: () => onPageChange(number),
                      child: Text('$number'),
                    ),
            ),
        IconButton(
          tooltip: t('pagination.next', defaultValue: 'Next page'),
          icon: const Icon(Icons.chevron_right),
          onPressed: page >= totalPages ? null : () => onPageChange(page + 1),
        ),
        if (pageSizeOptions != null && onPageSizeChange != null)
          SizedBox(
            width: MoleculeTheme.of(context).formWidth,
            child: Select<int>(
              label: t('pagination.pageSize', defaultValue: 'Page size'),
              options: {
                for (final option in pageSizeOptions!) option: '$option',
              },
              value: pageSize,
              onChanged: onPageSizeChange,
            ),
          ),
      ],
    ),
  );
}

double computeArticleProgress({
  required double top,
  required double height,
  required double viewport,
}) {
  final range = height - viewport;
  if (range <= 0) return top <= 0 ? 1 : 0;
  return (-top / range).clamp(0, 1);
}

double computeWindowProgress(double offset, double extent) =>
    extent <= 0 ? 0 : (offset / extent).clamp(0, 1);

/// Place around a scrollable. An optional article key restricts the range.
class ReadingProgressBar extends StatefulWidget {
  const ReadingProgressBar({
    super.key,
    required this.child,
    this.article,
    this.thickness,
    this.bottom = false,
    this.color,
  });
  final Widget child;
  final GlobalKey? article;
  final double? thickness;
  final bool bottom;
  final Color? color;
  @override
  State<ReadingProgressBar> createState() => _ReadingState();
}

class _ReadingState extends State<ReadingProgressBar> {
  final _viewport = GlobalKey();
  double _progress = 0;
  bool _scheduled = false;
  double _offset = 0, _extent = 0;
  void _update([ScrollMetrics? metrics]) {
    if (metrics != null) {
      _offset = metrics.pixels;
      _extent = metrics.maxScrollExtent;
    }
    if (_scheduled) return;
    _scheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _scheduled = false;
      if (!mounted) return;
      final article =
          widget.article?.currentContext?.findRenderObject() as RenderBox?;
      final viewport =
          _viewport.currentContext?.findRenderObject() as RenderBox?;
      final next = article != null && viewport != null
          ? computeArticleProgress(
              top: article.localToGlobal(Offset.zero, ancestor: viewport).dy,
              height: article.size.height,
              viewport: viewport.size.height,
            )
          : computeWindowProgress(_offset, _extent);
      if (next != _progress) setState(() => _progress = next);
    });
  }

  @override
  Widget build(BuildContext context) {
    _update();
    return Stack(
      key: _viewport,
      children: [
        NotificationListener<ScrollMetricsNotification>(
          onNotification: (e) {
            if (e.depth == 0) _update(e.metrics);
            return false;
          },
          child: NotificationListener<ScrollNotification>(
            onNotification: (e) {
              if (e.depth == 0) _update(e.metrics);
              return false;
            },
            child: widget.child,
          ),
        ),
        Positioned(
          left: 0,
          right: 0,
          top: widget.bottom ? null : 0,
          bottom: widget.bottom ? 0 : null,
          child: IgnorePointer(
            child: ListenableBuilder(
              listenable: translations,
              builder: (context, _) => LinearProgressIndicator(
                value: (_progress * 1000).round() / 1000,
                minHeight:
                    widget.thickness ??
                    MoleculeTheme.of(context).readingTrackHeight,
                color: widget.color,
                semanticsLabel: t(
                  'readingProgressBar.aria.label',
                  defaultValue: 'Reading progress',
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}
