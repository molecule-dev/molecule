import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum ScrollAlignment { start, center, end, auto }

typedef VirtualItem = ({
  Object key,
  int index,
  double start,
  double end,
  double size,
  int lane,
});
typedef ExtentEstimator = double Function(int);

const virtualScrollBond = Bond<VirtualScrollProvider>('virtual-scroll');

abstract interface class VirtualScrollProvider {
  String get name;
  Virtualizer createVirtualizer(VirtualOptions options);
}

class FlutterVirtualScroll implements VirtualScrollProvider {
  const FlutterVirtualScroll();
  @override
  String get name => 'flutter';
  @override
  Virtualizer createVirtualizer(VirtualOptions options) => Virtualizer(options);
}

class VirtualOptions {
  const VirtualOptions({
    required this.count,
    required this.estimateSize,
    this.axis = Axis.vertical,
    this.overscan = 1,
    this.paddingStart = 0,
    this.paddingEnd = 0,
    this.gap = 0,
    this.lanes = 1,
    this.isRtl = false,
    this.initialOffset = 0,
    this.getItemKey,
    this.onChange,
    this.enabled = true,
  }) : assert(
         count >= 0 &&
             lanes > 0 &&
             overscan >= 0 &&
             gap >= 0 &&
             paddingStart >= 0 &&
             paddingEnd >= 0,
       );
  final int count, overscan, lanes;
  final double paddingStart, paddingEnd, gap, initialOffset;
  final bool isRtl, enabled;
  final Axis axis;
  final ExtentEstimator estimateSize;
  final Object Function(int)? getItemKey;
  final ValueChanged<Virtualizer>? onChange;
  VirtualOptions copyWith({
    int? count,
    ExtentEstimator? estimateSize,
    Axis? axis,
    int? overscan,
    double? paddingStart,
    double? paddingEnd,
    double? gap,
    int? lanes,
    bool? isRtl,
    double? initialOffset,
    Object Function(int)? getItemKey,
    ValueChanged<Virtualizer>? onChange,
    bool? enabled,
  }) => VirtualOptions(
    count: count ?? this.count,
    estimateSize: estimateSize ?? this.estimateSize,
    axis: axis ?? this.axis,
    overscan: overscan ?? this.overscan,
    paddingStart: paddingStart ?? this.paddingStart,
    paddingEnd: paddingEnd ?? this.paddingEnd,
    gap: gap ?? this.gap,
    lanes: lanes ?? this.lanes,
    isRtl: isRtl ?? this.isRtl,
    initialOffset: initialOffset ?? this.initialOffset,
    getItemKey: getItemKey ?? this.getItemKey,
    onChange: onChange ?? this.onChange,
    enabled: enabled ?? this.enabled,
  );
}

/// Keeps an ordered extent index for each lane. Only the visible range and
/// overscan are built, including when items have different measured sizes.
class Virtualizer extends ChangeNotifier {
  Virtualizer(this._options) {
    controller = ScrollController(
      initialScrollOffset: options.initialOffset,
      onAttach: _attach,
      onDetach: _detach,
    )..addListener(_changed);
    _layout();
  }
  VirtualOptions _options;
  VirtualOptions get options => _options;
  late final ScrollController controller;
  List<List<VirtualItem>> _lanes = [];
  final _items = <VirtualItem>[];
  final _sizes = <Object, double>{};
  double _total = 0;
  void _attach(ScrollPosition p) => p.isScrollingNotifier.addListener(_changed);
  void _detach(ScrollPosition p) =>
      p.isScrollingNotifier.removeListener(_changed);
  void _changed() {
    notifyListeners();
    options.onChange?.call(this);
  }

  void _layout() {
    final o = options;
    _items.clear();
    _lanes = List.generate(o.lanes, (_) => <VirtualItem>[]);
    final ends = List.filled(o.lanes, o.paddingStart);
    if (!o.enabled) {
      _total = 0;
      return;
    }
    for (var i = 0; i < o.count; i++) {
      var lane = 0;
      for (var j = 1; j < o.lanes; j++) {
        if (ends[j] < ends[lane]) lane = j;
      }
      final key = o.getItemKey?.call(i) ?? i;
      final size = _sizes[key] ?? o.estimateSize(i);
      if (!size.isFinite || size <= 0) throw ArgumentError.value(size, 'size');
      final start = ends[lane] + (_lanes[lane].isEmpty ? 0 : o.gap);
      final item = (
        key: key,
        index: i,
        start: start,
        end: start + size,
        size: size,
        lane: lane,
      );
      _lanes[lane].add(item);
      _items.add(item);
      ends[lane] = item.end;
    }
    _total = ends.reduce(math.max) + o.paddingEnd;
  }

  double getTotalSize() => _total;
  bool isScrolling() =>
      controller.hasClients && controller.position.isScrollingNotifier.value;
  double getScrollOffset() => controller.hasClients
      ? controller.offset
      : controller.initialScrollOffset;
  double get _viewport =>
      controller.hasClients && controller.position.hasViewportDimension
      ? controller.position.viewportDimension
      : 0;
  List<VirtualItem> getVirtualItems({double? viewport}) {
    final start = getScrollOffset(), end = start + (viewport ?? _viewport);
    final result = <VirtualItem>[];
    if (end <= start) return result;
    for (final lane in _lanes) {
      var low = 0, high = lane.length;
      while (low < high) {
        final mid = (low + high) ~/ 2;
        if (lane[mid].end <= start) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }
      var last = low;
      while (last < lane.length && lane[last].start < end) {
        last++;
      }
      result.addAll(
        lane.getRange(
          math.max(0, low - options.overscan),
          math.min(lane.length, last + options.overscan),
        ),
      );
    }
    return result..sort((a, b) => a.index.compareTo(b.index));
  }

  Future<void> scrollToIndex(
    int index, {
    ScrollAlignment align = ScrollAlignment.auto,
    Duration duration = Duration.zero,
  }) async {
    if (index < 0 || index >= _items.length) return;
    final item = _items[index], offset = getScrollOffset();
    final target = switch (align) {
      ScrollAlignment.start => item.start,
      ScrollAlignment.end => item.end - _viewport,
      ScrollAlignment.center => (item.start + item.end - _viewport) / 2,
      ScrollAlignment.auto =>
        item.start < offset
            ? item.start
            : item.end > offset + _viewport
            ? item.end - _viewport
            : offset,
    };
    await scrollToOffset(target, duration: duration);
  }

  Future<void> scrollToOffset(
    double offset, {
    Duration duration = Duration.zero,
  }) async {
    if (!options.enabled || !controller.hasClients) return;
    final to = offset.clamp(0, math.max(0.0, _total - _viewport)).toDouble();
    if (duration == Duration.zero) {
      controller.jumpTo(to);
    } else {
      await controller.animateTo(to, duration: duration, curve: Curves.easeOut);
    }
  }

  void resizeItem(int index, double size) {
    if (!size.isFinite || size <= 0) throw ArgumentError.value(size);
    final key = _items[index].key;
    if (_sizes[key] == size) return;
    _sizes[key] = size;
    _layout();
    _changed();
  }

  void measureElement(int index, BuildContext element) {
    final size = element.size;
    if (size != null)
      resizeItem(
        index,
        options.axis == Axis.vertical ? size.height : size.width,
      );
  }

  void measure() {
    _sizes.clear();
    _layout();
    _changed();
  }

  void setCount(int count) => setOptions(options.copyWith(count: count));
  void setOptions(VirtualOptions next) {
    if (next.axis != options.axis) _sizes.clear();
    _options = next;
    _layout();
    _changed();
  }

  void destroy() => dispose();
  @override
  void dispose() {
    for (final p in controller.positions) {
      _detach(p);
    }
    controller.dispose();
    _items.clear();
    _lanes.clear();
    _sizes.clear();
    super.dispose();
  }
}

class VirtualList extends StatelessWidget {
  const VirtualList({
    super.key,
    required this.model,
    required this.itemBuilder,
  });
  final Virtualizer model;
  final Widget Function(BuildContext, VirtualItem) itemBuilder;
  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) => ListenableBuilder(
      listenable: model,
      builder: (context, _) {
        final o = model.options;
        final vertical = o.axis == Axis.vertical;
        final cross =
            (vertical ? constraints.maxWidth : constraints.maxHeight) / o.lanes;
        final viewport = vertical
            ? constraints.maxHeight
            : constraints.maxWidth;
        final total = model.getTotalSize();
        return Directionality(
          textDirection: o.isRtl ? TextDirection.rtl : TextDirection.ltr,
          child: SingleChildScrollView(
            scrollDirection: o.axis,
            controller: model.controller,
            child: SizedBox(
              width: vertical ? constraints.maxWidth : total,
              height: vertical ? total : constraints.maxHeight,
              child: Stack(
                children: [
                  for (final item in model.getVirtualItems(viewport: viewport))
                    PositionedDirectional(
                      key: ValueKey(item.key),
                      start: vertical ? cross * item.lane : item.start,
                      top: vertical ? item.start : cross * item.lane,
                      width: vertical ? cross : item.size,
                      height: vertical ? item.size : cross,
                      child: itemBuilder(context, item),
                    ),
                ],
              ),
            ),
          ),
        );
      },
    ),
  );
}
