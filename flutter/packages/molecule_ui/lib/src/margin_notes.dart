import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class MarginBlock {
  const MarginBlock(
    this.id,
    this.content, {
    this.noteIds = const [],
    this.marked = false,
  });
  final String id;
  final Widget content;
  final List<String> noteIds;
  final bool marked;
}

class MarginNote {
  const MarginNote(this.id, this.kind, this.content);
  final String id, kind;
  final Widget content;
}

class MarginKind {
  const MarginKind(
    this.id,
    this.label, {
    this.defaultOn = true,
    this.tapOnly = false,
  });
  final String id, label;
  final bool defaultOn, tapOnly;
}

class MarginRow {
  MarginRow(this.id);
  final String id;
  final List<MarginBlock> blocks = [];
  final List<MarginNote> notes = [];
  final Set<String> noteIds = {};
}

/// Deduplicate consecutive plain notes, retain distinct rich widgets and
/// align rows by overlap with the opening block, not transitive overlap.
List<MarginRow> buildMarginRows(
  List<MarginBlock> blocks,
  List<MarginNote> notes,
) {
  final byId = {for (final n in notes) n.id: n};
  final placed = <String>{}, rows = <MarginRow>[];
  var previous = <(String, String), String>{};
  Set<String> opening = {};
  for (final b in blocks) {
    final ids = <String>{}, current = <(String, String), String>{};
    for (final id in b.noteIds) {
      final note = byId[id];
      if (note == null) continue;
      final content = note.content;
      if (content is Text && content.data != null) {
        final key = (note.kind, content.data!.trim());
        final first = previous[key] ?? id;
        current.putIfAbsent(key, () => first);
        ids.add(first);
      } else {
        ids.add(id);
      }
    }
    previous = current;
    if (rows.isEmpty ||
        !(opening.isEmpty && ids.isEmpty || ids.any(opening.contains))) {
      rows.add(MarginRow(b.id));
      opening = ids;
    }
    final row = rows.last;
    row.blocks.add(
      MarginBlock(b.id, b.content, noteIds: ids.toList(), marked: b.marked),
    );
    row.noteIds.addAll(ids);
    for (final id in ids) {
      if (placed.add(id)) row.notes.add(byId[id]!);
    }
  }
  return rows;
}

class MarginNotes extends StatefulWidget {
  const MarginNotes({
    super.key,
    required this.blocks,
    this.notes = const [],
    this.kinds = const [],
    this.shownKinds,
    this.onShownKindsChange,
    this.markLabel,
    this.gutterWidth,
    this.measure,
  });
  final List<MarginBlock> blocks;
  final List<MarginNote> notes;
  final List<MarginKind> kinds;
  final List<String>? shownKinds;
  final ValueChanged<List<String>>? onShownKindsChange;
  final String? markLabel;
  final double? gutterWidth, measure;
  @override
  State<MarginNotes> createState() => _NotesState();
}

class _NotesState extends State<MarginNotes> {
  late Set<String> own = {
    for (final k in widget.kinds)
      if (k.defaultOn) k.id,
  };
  late List<MarginRow> rows;
  final keys = <String, GlobalKey>{};
  final viewport = GlobalKey();
  String? pinned, reading, highlight;
  Set<String> related = {};
  Set<String> get shown => widget.shownKinds?.toSet() ?? own;
  @override
  void initState() {
    super.initState();
    refresh();
  }

  @override
  void didUpdateWidget(MarginNotes oldWidget) {
    super.didUpdateWidget(oldWidget);
    refresh();
  }

  void refresh() {
    rows = buildMarginRows(widget.blocks, widget.notes);
    keys.removeWhere((k, _) => !rows.any((row) => row.id == k));
    for (final row in rows) {
      keys.putIfAbsent(row.id, GlobalKey.new);
    }
    if (!keys.containsKey(reading))
      reading = rows.where((r) => r.noteIds.isNotEmpty).firstOrNull?.id;
    if (!widget.blocks.any((b) => b.id == pinned)) pinned = null;
  }

  bool visible(MarginNote n) =>
      !widget.kinds.any((k) => k.id == n.kind) || shown.contains(n.kind);
  bool track(ScrollNotification event) {
    if (event.depth != 0) return false;
    final view = viewport.currentContext?.findRenderObject() as RenderBox?;
    if (view == null || !view.hasSize) return false;
    String? next;
    for (final row in rows) {
      if (row.noteIds.isEmpty) continue;
      next ??= row.id;
      final box =
          keys[row.id]?.currentContext?.findRenderObject() as RenderBox?;
      if (box == null || !box.hasSize) continue;
      if (box.localToGlobal(Offset.zero, ancestor: view).dy >
          view.size.height * .35)
        break;
      next = row.id;
    }
    if (next != reading) setState(() => reading = next);
    return false;
  }

  Widget get switches => Semantics(
    container: true,
    label: t('marginNotes.aria.toggles', defaultValue: 'Show or hide notes'),
    child: Wrap(
      children: [
        for (final kind in widget.kinds)
          FilterChip(
            label: Text(kind.label),
            selected: shown.contains(kind.id),
            onSelected: (value) {
              final next = {...shown};
              if (value) {
                next.add(kind.id);
              } else {
                next.remove(kind.id);
              }
              if (widget.shownKinds == null) setState(() => own = next);
              widget.onShownKindsChange?.call(next.toList());
            },
          ),
      ],
    ),
  );
  Widget tint(Widget child, bool active, ValueChanged<bool> change) =>
      FocusableActionDetector(
        onFocusChange: change,
        onShowHoverHighlight: change,
        child: ColoredBox(
          color: active
              ? Theme.of(context).colorScheme.primaryContainer
              : Theme.of(context).colorScheme.surface,
          child: child,
        ),
      );
  Widget note(MarginNote n) => tint(
    n.content,
    related.contains(n.id),
    (active) => setState(() => highlight = active ? n.id : null),
  );
  Widget block(MarginBlock b, bool small) {
    final content = Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (b.marked && !small)
          Semantics(
            container: true,
            image: widget.markLabel?.trim().isNotEmpty == true,
            label: widget.markLabel,
            excludeSemantics: true,
            child: Icon(Icons.circle, size: MoleculeTheme.of(context).smallGap),
          ),
        Expanded(child: b.content),
        if (small && b.noteIds.isNotEmpty)
          IconButton(
            isSelected: pinned == b.id,
            tooltip: t(
              'marginNotes.aria.pin',
              defaultValue: 'Pin the notes for this section',
            ),
            onPressed: () =>
                setState(() => pinned = pinned == b.id ? null : b.id),
            icon: const Icon(Icons.push_pin_outlined),
            selectedIcon: const Icon(Icons.push_pin),
          ),
      ],
    );
    return b.noteIds.isEmpty
        ? content
        : tint(
            content,
            b.noteIds.contains(highlight),
            (active) =>
                setState(() => related = active ? b.noteIds.toSet() : {}),
          );
  }

  Widget panel() {
    final notes = {for (final n in widget.notes) n.id: n};
    final ids = pinned == null
        ? rows.where((r) => r.id == reading).firstOrNull?.noteIds
        : rows
              .expand((r) => r.blocks)
              .where((b) => b.id == pinned)
              .firstOrNull
              ?.noteIds;
    final tap = {
      for (final k in widget.kinds)
        if (k.tapOnly) k.id,
    };
    return Semantics(
      liveRegion: true,
      container: true,
      label: t(
        'marginNotes.aria.panel',
        defaultValue: 'Notes for this section',
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final id in ids ?? const <String>[])
              if (notes[id] case final n?)
                if (visible(n) || pinned != null && tap.contains(n.kind))
                  n.content,
            if (pinned != null)
              TextButton(
                onPressed: () => setState(() => pinned = null),
                child: Text(
                  t('marginNotes.dismiss', defaultValue: 'Hide notes'),
                ),
              ),
            if (widget.kinds.isNotEmpty) switches,
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => LayoutBuilder(
      builder: (context, bounds) {
        final tokens = MoleculeTheme.of(context);
        final gutter = widget.gutterWidth ?? tokens.formWidth / 2;
        final small = bounds.maxWidth < tokens.formWidth + gutter + tokens.gap;
        final hasNotes = rows.any((row) => row.notes.isNotEmpty);
        return Column(
          children: [
            if (hasNotes && !small && widget.kinds.isNotEmpty) switches,
            Expanded(
              child: NotificationListener<ScrollNotification>(
                onNotification: track,
                child: SingleChildScrollView(
                  key: viewport,
                  child: ConstrainedBox(
                    constraints: BoxConstraints(
                      maxWidth:
                          (widget.measure ?? tokens.contentWidth) +
                          (small ? 0 : gutter),
                    ),
                    child: Column(
                      spacing: tokens.gap,
                      children: [
                        for (final row in rows)
                          Row(
                            key: keys[row.id],
                            crossAxisAlignment: CrossAxisAlignment.start,
                            spacing: tokens.gap,
                            children: [
                              Expanded(
                                child: Column(
                                  spacing: tokens.smallGap,
                                  children: [
                                    for (final b in row.blocks) block(b, small),
                                  ],
                                ),
                              ),
                              if (hasNotes && !small)
                                SizedBox(
                                  width: gutter,
                                  child: Semantics(
                                    container: true,
                                    label: t(
                                      'marginNotes.aria.notes',
                                      defaultValue: 'Notes',
                                    ),
                                    child: Column(
                                      crossAxisAlignment:
                                          CrossAxisAlignment.stretch,
                                      spacing: tokens.smallGap,
                                      children: row.notes
                                          .where(visible)
                                          .map(note)
                                          .toList(),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
            if (hasNotes && small)
              ConstrainedBox(
                constraints: BoxConstraints(maxHeight: bounds.maxHeight * .4),
                child: panel(),
              ),
          ],
        );
      },
    ),
  );
}
