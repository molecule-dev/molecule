import 'package:molecule_core/molecule_core.dart';

import 'margin_notes.dart';
export 'margin_assets.dart';

String escapeNoteHtml(String value) => value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/// Use the unnamed constructor for plain user content. The trusted variant
/// accepts pre-sanitized markup, including rich text from a publisher.
class NoteContent {
  NoteContent(String text) : html = escapeNoteHtml(text);
  const NoteContent.trusted(this.html);
  final String html;
}

class HtmlBlock {
  const HtmlBlock(
    this.id,
    this.body, {
    this.noteIds = const [],
    this.marked = false,
    this.section,
  });
  final String id;
  final NoteContent body;
  final List<String> noteIds;
  final bool marked;
  final String? section;
}

class HtmlNote {
  const HtmlNote(this.id, this.kind, this.body, {this.label});
  final String id, kind;
  final NoteContent body;
  final String? label;
}

class _Row {
  _Row(this.id, this.opening, this.section);
  final String id;
  final Set<String> opening;
  final String? section;
  final ids = <String>{};
  final notes = <HtmlNote>[];
  final blocks = StringBuffer();
}

typedef RenderedMarginNotes = ({
  String html,
  String switchesHtml,
  bool hasNotes,
});
RenderedMarginNotes renderMarginNotes(
  List<HtmlBlock> blocks, {
  List<HtmlNote> notes = const [],
  List<MarginKind> kinds = const [],
  String? markLabel,
  String id = 'margin-notes',
  Map<String, String> accents = const {},
}) {
  final esc = escapeNoteHtml;
  final byId = {for (final n in notes) n.id: n};
  final tap = {
    for (final k in kinds)
      if (k.tapOnly) k.id,
  };
  final hidden = {
    for (final k in kinds)
      if (!k.defaultOn) k.id,
  };
  final root = esc(id);
  String accentAttr(String kind) {
    final custom = accents[kind];
    if (custom != null) {
      if (!RegExp(r'^(?:#[a-fA-F0-9]{3,8}|[a-zA-Z]+|var\(--[\w-]+\))$')
          .hasMatch(custom))
        throw ArgumentError('Invalid accent');
      return ' style="--mn-note-accent: $custom"';
    }
    final index = kinds.indexWhere((k) => k.id == kind);
    final slot = index < 0 ? 1 : index + 1;
    if (slot <= 3) return ' data-mn-accent="$slot"';
    return ' style="--mn-note-accent: var(--mn-accent-$slot)"';
  }

  String switches(String placement, List<MarginKind> activeKinds) {
    if (activeKinds.isEmpty) return '';
    final label = esc(
      t('marginNotes.aria.toggles', defaultValue: 'Show or hide notes'),
    );
    final output = StringBuffer(
      '<div role="group" aria-label="$label" data-mn-switches="$placement" data-mn-for="$root" data-mol-id="margin-notes-switches-$placement">',
    );
    for (final kind in activeKinds) {
      final key = esc(kind.id);
      output.write(
        '<button type="button" role="switch" aria-checked="${kind.defaultOn}" data-mn-switch data-mn-kind="$key" data-mn-for="$root" data-mol-id="margin-notes-switch-$placement-$key"${accentAttr(kind.id)}><span data-mn-track aria-hidden="true"><span data-mn-knob></span></span><span data-mn-switch-label>${esc(kind.label)}</span></button>',
      );
    }
    return '$output</div>';
  }

  String note(HtmlNote n, String rowId, bool hide) {
    final label = (n.label ?? '').isEmpty
        ? ''
        : '<p data-mn-note-label>${esc(n.label!)}</p>';
    final key = esc(n.id);
    return '<aside id="$root-note-$key" data-mn-note="$key" data-mn-kind="${esc(n.kind)}" data-mn-where="gutter" data-mn-home="${esc(rowId)}" tabindex="0"${hide ? ' hidden' : ''} data-mol-id="margin-note-gutter-$key"${accentAttr(n.kind)}>$label<div data-mn-note-body>${n.body.html}</div></aside>';
  }

  final rows = <_Row>[], placed = <String>{};
  var previous = <(String, String, String), String>{};
  for (final block in blocks) {
    final current = <(String, String, String), String>{}, ids = <String>{};
    for (final key in block.noteIds) {
      final n = byId[key];
      if (n == null) continue;
      final signature = (n.kind, n.label ?? '', n.body.html.trim());
      final canonical = previous[signature] ?? key;
      current.putIfAbsent(signature, () => canonical);
      ids.add(canonical);
    }
    previous = current;
    final last = rows.lastOrNull;
    final bool sameRow;
    if (last == null) {
      sameRow = false;
    } else if (block.section != null) {
      sameRow = last.section == block.section;
    } else if (last.section != null) {
      sameRow = false;
    } else {
      final opening = last.opening;
      final exact = opening.length == ids.length && opening.containsAll(ids);
      final shared = ids.any(
        (key) => opening.contains(key) && !tap.contains(byId[key]!.kind),
      );
      sameRow = exact || shared;
    }
    if (!sameRow) rows.add(_Row(block.id, ids, block.section));
    final row = rows.last;
    row.ids.addAll(ids);
    for (final key in ids) {
      if (placed.add(key)) row.notes.add(byId[key]!);
    }
    final mark = (markLabel ?? '').trim().isEmpty
        ? 'aria-hidden="true"'
        : 'role="img" aria-label="${esc(markLabel!)}"';
    final key = esc(block.id);
    row.blocks.write(
      '<div data-mn-block id="$key"${ids.isEmpty ? '' : ' data-mn-notes="${esc(ids.join(' '))}" tabindex="0"'}${block.marked ? ' data-mn-marked' : ''} data-mol-id="margin-notes-block-$key">',
    );
    if (block.marked)
      row.blocks.write(
        '<span data-mn-mark $mark data-mol-id="margin-notes-mark-$key"></span>',
      );
    row.blocks.write('${block.body.html}</div>');
  }
  final has = placed.isNotEmpty;
  final placedKinds = {
    for (final row in rows)
      for (final n in row.notes) n.kind,
  };
  final activeKinds = [
    for (final k in kinds)
      if (placedKinds.contains(k.id)) k,
  ];
  final activeTap = {
    for (final k in activeKinds)
      if (k.tapOnly) k.id,
  };
  final out = StringBuffer(
    '<div data-mn-root id="$root"${has ? ' data-mn-has-notes' : ''} data-mn-kinds="${esc(activeKinds.map((k) => k.id).join(' '))}" data-mn-tap-kinds="${esc(activeTap.join(' '))}" data-mol-id="margin-notes"><div data-mn-rows>',
  );
  for (final row in rows) {
    final sec = row.section;
    final secAttr = sec == null ? '' : ' data-mn-section="${esc(sec)}"';
    out.write(
      '<div data-mn-row="${esc(row.id)}"$secAttr data-mn-row-notes="${esc(row.ids.join(' '))}" data-mol-id="margin-notes-row-${esc(row.id)}"><div data-mn-prose>${row.blocks}</div>',
    );
    if (has) {
      out.write(
        '<div data-mn-gutter role="complementary" aria-label="${esc(t('marginNotes.aria.notes', defaultValue: 'Notes'))}"><div data-mn-sticky>',
      );
      for (final n in row.notes) {
        out.write(note(n, row.id, hidden.contains(n.kind)));
      }
      out.write('</div></div>');
    }
    out.write('</div>');
  }
  out.write('</div>');
  if (has) {
    out.write(
      '<div data-mn-bar data-mol-id="margin-notes-bar"><div data-mn-panel role="region" aria-live="polite" aria-label="${esc(t('marginNotes.aria.panel', defaultValue: 'Notes for this section'))}" data-mol-id="margin-notes-panel"><button type="button" data-mn-dismiss hidden data-mol-id="margin-notes-dismiss">${esc(t('marginNotes.dismiss', defaultValue: 'Hide notes'))}</button></div>${switches('bar', activeKinds)}</div>',
    );
  }
  return (
    html: '$out</div>',
    switchesHtml: has ? switches('side', activeKinds) : '',
    hasNotes: has,
  );
}
