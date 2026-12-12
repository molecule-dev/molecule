import 'package:flutter_layout_grid/flutter_layout_grid.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'layouts.dart';

class CardGrid extends StatelessWidget {
  const CardGrid({
    super.key,
    required this.children,
    this.columns = 3,
    this.gap = 'md',
  }) : assert(columns > 0 && columns <= 6);
  final List<Widget> children;
  final int columns;
  final String gap;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    if (children.isEmpty) return const SizedBox.shrink();
    return LayoutBuilder(
      builder: (context, c) {
        final count = c.maxWidth < theme.tablet ? 1 : columns;
        return LayoutGrid(
          columnSizes: List.filled(count, 1.fr),
          rowSizes: List.filled((children.length / count).ceil(), auto),
          columnGap: theme.spacing(gap),
          rowGap: theme.spacing(gap),
          children: children,
        );
      },
    );
  }
}

class BentoItem {
  const BentoItem(
    this.id,
    this.content, {
    this.colSpan = 4,
    this.rowSpan = 1,
    this.area,
  }) : assert(rowSpan > 0 && colSpan > 0);
  final String id;
  final Widget content;
  final int colSpan, rowSpan;
  final String? area;
}

class BentoGrid extends StatelessWidget {
  const BentoGrid({
    super.key,
    required this.items,
    this.columns = 12,
    this.gap = 'md',
    this.areas,
  }) : assert(columns > 0);
  final List<BentoItem> items;
  final int columns;
  final String? areas, gap;
  @override
  Widget build(BuildContext context) {
    if (items.isEmpty) return const SizedBox.shrink();
    final spacing = MoleculeTheme.of(context).spacing(gap ?? 'md');
    final template = areas;
    if (template != null) {
      final quoted = RegExp('["\x27]([^"\x27]+)["\x27]').allMatches(template);
      final rows =
          (quoted.isEmpty
                  ? template.trim().split('\n')
                  : quoted.map((m) => m[1]!))
              .map((row) => row.trim().split(RegExp(r'\s+')))
              .toList();
      if (rows.any((r) => r.length != rows.first.length))
        throw ArgumentError('Grid rows must have equal width');
      return LayoutGrid(
        areas: rows.map((r) => r.join(' ')).join('\n'),
        columnSizes: List.filled(rows.first.length, 1.fr),
        rowSizes: List.filled(rows.length, auto),
        columnGap: spacing,
        rowGap: spacing,
        children: [
          for (final item in items)
            NamedAreaGridPlacement(
              key: ValueKey(item.id),
              areaName: item.area ?? item.id,
              child: item.content,
            ),
        ],
      );
    }
    final occupied = <Set<int>>[];
    final placed = <Widget>[];
    int row = 0, col = 0;
    for (final item in items) {
      final width = item.colSpan.clamp(1, columns);
      while (true) {
        if (col + width > columns) {
          row++;
          col = 0;
        }
        while (occupied.length < row + item.rowSpan) {
          occupied.add({});
        }
        final cells = List.generate(width, (index) => col + index);
        if (occupied
            .skip(row)
            .take(item.rowSpan)
            .every((r) => !cells.any(r.contains))) {
          for (final r in occupied.skip(row).take(item.rowSpan)) {
            r.addAll(cells);
          }
          placed.add(
            GridPlacement(
              key: ValueKey(item.id),
              columnStart: col,
              rowStart: row,
              columnSpan: width,
              rowSpan: item.rowSpan,
              child: item.content,
            ),
          );
          col += width;
          break;
        }
        col++;
      }
    }
    return LayoutGrid(
      columnSizes: List.filled(columns, 1.fr),
      rowSizes: List.filled(occupied.length, auto),
      columnGap: spacing,
      rowGap: spacing,
      children: placed,
    );
  }
}
