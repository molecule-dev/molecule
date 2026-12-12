import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'search.dart';
import 'search_query.dart';
import 'storage.dart';

class SessionHit<T> {
  const SessionHit(this.hit, {this.related = false});
  final SearchHit<T> hit;
  final bool related;
}

class SearchSession<T extends SearchDoc> extends ChangeNotifier {
  SearchSession({
    required this.index,
    required this.onOpen,
    this.limit = 60,
    this.prefetch,
    this.augment,
    this.augmentWhen,
    this.augmentDelay = const Duration(milliseconds: 250),
    this.storage,
    this.rememberKey,
    this.rememberFor = const Duration(minutes: 30),
    this.location,
    this.onEscape,
  }) {
    location?.addListener(_locationChanged);
    if (location?.value.isNotEmpty == true) {
      setQuery(location!.value);
    } else if (storage != null && rememberKey != null) {
      unawaited(_restore());
    }
  }
  final ClientIndex<T> index;
  final ValueChanged<T> onOpen;
  final ValueChanged<T>? prefetch;
  final int limit;
  final Duration augmentDelay, rememberFor;
  final Future<List<T>> Function(SearchQuery)? augment;
  final bool Function(SearchQuery)? augmentWhen;
  final StorageProvider? storage;
  final String? rememberKey;
  final ValueNotifier<String>? location;
  final VoidCallback? onEscape;
  final input = TextEditingController();
  final focusNode = FocusNode();
  int _epoch = 0;
  int activeIndex = -1;
  String query = '';
  List<SessionHit<T>> hits = const [];
  SearchQuery parsed = const SearchQuery('');
  bool get active => query.trim().isNotEmpty;
  bool get ranked => parsed.text.trim().isNotEmpty || parsed.phrases.isNotEmpty;
  Timer? _timer, _mirror;
  void _locationChanged() {
    if (location!.value != query) setQuery(location!.value);
  }

  Future<void> _restore() async {
    try {
      final raw = await storage!.read(rememberKey!);
      if (raw == null || _epoch != 0) return;
      final saved = jsonDecode(raw) as Map<String, dynamic>;
      final age = DateTime.now().millisecondsSinceEpoch - (saved['at'] as int);
      if (age <= rememberFor.inMilliseconds) setQuery(saved['q'] as String);
    } catch (_) {
      return;
    }
  }

  Future<void> _persist() async {
    if (location != null && location!.value != query) location!.value = query;
    if (storage == null || rememberKey == null) return;
    try {
      if (query.isEmpty) {
        await storage!.remove(rememberKey!);
      } else {
        await storage!.write(
          rememberKey!,
          jsonEncode({'at': DateTime.now().millisecondsSinceEpoch, 'q': query}),
        );
      }
    } catch (_) {
      return;
    }
  }

  void setQuery(String text) {
    final epoch = ++_epoch;
    _timer?.cancel();
    _mirror?.cancel();
    if (input.text != text)
      input.value = TextEditingValue(
        text: text,
        selection: TextSelection.collapsed(offset: text.length),
      );
    query = text;
    activeIndex = -1;
    parsed = parseQuery(
      text,
      filterFields: index.options.filterFields,
      limit: limit,
    );
    hits = active
        ? index.query(parsed).map((hit) => SessionHit<T>(hit)).toList()
        : [];
    if (location != null || rememberKey != null)
      _mirror = Timer(const Duration(milliseconds: 200), _persist);
    final words = parsed.text
        .toLowerCase()
        .split(RegExp(r'\s+'))
        .where((w) => w.isNotEmpty)
        .toList();
    if (augment != null &&
        (augmentWhen?.call(parsed) ??
            (words.length >= 2 || parsed.phrases.isNotEmpty))) {
      _timer = Timer(augmentDelay, () async {
        final List<T> extra;
        try {
          extra = await augment!(parsed);
        } catch (_) {
          return;
        }
        if (epoch != _epoch || extra.isEmpty) return;
        final own = {for (final entry in hits) entry.hit.id: entry};
        final extract = index.options.extractField ?? extractFieldText;
        final complete =
            words.isNotEmpty &&
            hits.any(
              (h) => words.every(
                (word) => index.options.fields.any(
                  (field) =>
                      extract(h.hit.doc, field).toLowerCase().contains(word),
                ),
              ),
            );
        final seen = <String>{};
        final related = <SessionHit<T>>[];
        for (final doc in extra) {
          final id = doc[index.options.idField].toString();
          if (!seen.add(id) || complete && own.containsKey(id)) continue;
          related.add(
            SessionHit<T>(
              own[id]?.hit ??
                  (
                    id: id,
                    score: 0.0,
                    doc: doc,
                    terms: <String>[],
                    fields: <String>[],
                  ),
              related: true,
            ),
          );
        }
        hits = complete
            ? [...hits, ...related]
            : [...related, ...hits.where((h) => !seen.contains(h.hit.id))];
        _publish();
      });
    }
    _publish();
  }

  void _publish() {
    if (ranked && prefetch != null) {
      for (final result in hits.take(5)) {
        prefetch!(result.hit.doc);
      }
    }
    notifyListeners();
  }

  void removeFilter(int i) {
    final filters = parsed.filters.toList()..removeAt(i);
    setQuery(
      formatQuery(
        SearchQuery(
          parsed.text,
          phrases: parsed.phrases,
          exclude: parsed.exclude,
          filters: filters,
        ),
      ),
    );
  }

  void clear() => setQuery('');
  void activate(int i) {
    activeIndex = i >= 0 && i < hits.length ? i : -1;
    notifyListeners();
  }

  void open(int i) {
    if (i >= 0 && i < hits.length) onOpen(hits[i].hit.doc);
  }

  KeyEventResult handleKey(FocusNode _, KeyEvent e) {
    if (e is KeyUpEvent) return KeyEventResult.ignored;
    if (e.logicalKey == LogicalKeyboardKey.escape) {
      if (query.isNotEmpty) {
        clear();
      } else if (onEscape != null) {
        onEscape!();
      } else {
        focusNode.unfocus();
      }
      return KeyEventResult.handled;
    }
    if (hits.isEmpty) return KeyEventResult.ignored;
    switch (e.logicalKey) {
      case LogicalKeyboardKey.arrowDown:
        activate((activeIndex + 1) % hits.length);
      case LogicalKeyboardKey.arrowUp:
        activate(activeIndex <= 0 ? hits.length - 1 : activeIndex - 1);
      case LogicalKeyboardKey.enter:
        if (e is KeyDownEvent) open(activeIndex < 0 ? 0 : activeIndex);
      default:
        return KeyEventResult.ignored;
    }
    return KeyEventResult.handled;
  }

  @override
  void dispose() {
    _epoch++;
    _timer?.cancel();
    _mirror?.cancel();
    location?.removeListener(_locationChanged);
    focusNode.dispose();
    input.dispose();
    super.dispose();
  }
}

class SearchResultView {
  const SearchResultView({
    required this.href,
    required this.title,
    this.description,
    this.meta = const [],
    this.mono = false,
    this.state,
  });
  final String href, title;
  final String? description;
  final List<String> meta;
  final bool mono;
  final Object? state;
}

class Highlight extends StatelessWidget {
  const Highlight(this.text, this.terms, {super.key});
  final String text;
  final List<String> terms;
  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Text.rich(
      TextSpan(
        children: [
          for (final segment in highlightMatches(text, terms))
            TextSpan(
              text: segment.text,
              style: segment.hit
                  ? DefaultTextStyle.of(context).style.copyWith(
                      backgroundColor: colors.tertiaryContainer,
                      color: colors.onTertiaryContainer,
                    )
                  : null,
            ),
        ],
      ),
    );
  }
}

class SearchResults<T extends SearchDoc> extends StatelessWidget {
  const SearchResults({
    super.key,
    required this.session,
    required this.view,
    required this.emptyText,
    this.action,
    this.renderLink,
  });
  final SearchSession<T> session;
  final SearchResultView Function(T doc) view;
  final Widget Function(T doc)? action;
  final Widget Function(SearchResultView, Widget, VoidCallback)? renderLink;
  final String emptyText;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: session,
    builder: (context, _) {
      if (session.hits.isEmpty)
        return Semantics(liveRegion: true, child: Text(emptyText));
      return Semantics(
        container: true,
        label: t('searchUi.results', defaultValue: 'Search results'),
        child: ListView.builder(
          shrinkWrap: true,
          itemCount: session.hits.length,
          itemBuilder: (context, i) {
            final result = session.hits[i],
                doc = result.hit.doc,
                display = view(doc);
            void open() => session.open(i);
            final tile = ListTile(
              key: ValueKey(result.hit.id),
              selected: i == session.activeIndex,
              onTap: renderLink == null ? open : null,
              title: Highlight(display.title, result.hit.terms),
              subtitle: Wrap(
                spacing: MoleculeTheme.of(context).smallGap,
                children: [
                  if (display.description != null)
                    Highlight(display.description!, result.hit.terms),
                  for (final label in display.meta) Text(label),
                  if (result.related)
                    Text(t('searchUi.related', defaultValue: 'related')),
                ],
              ),
              trailing: action?.call(doc),
            );
            return MouseRegion(
              onEnter: (_) {
                session.activate(i);
                session.prefetch?.call(doc);
              },
              child: renderLink?.call(display, tile, open) ?? tile,
            );
          },
        ),
      );
    },
  );
}

class SearchBox<T extends SearchDoc> extends StatelessWidget {
  const SearchBox({
    super.key,
    required this.session,
    required this.placeholder,
    this.label,
    this.examples = const [],
    this.autofocus = false,
    this.afterField,
  });
  final SearchSession<T> session;
  final String placeholder;
  final String? label;
  final List<String> examples;
  final bool autofocus;
  final Widget? afterField;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: session,
    builder: (context, _) => Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Focus(
          canRequestFocus: false,
          onKeyEvent: session.handleKey,
          child: TextField(
            controller: session.input,
            focusNode: session.focusNode,
            autofocus: autofocus,
            onChanged: session.setQuery,
            decoration: InputDecoration(
              labelText:
                  label ?? t('searchUi.dialogLabel', defaultValue: 'Search'),
              hintText: placeholder,
              suffixIcon: session.active
                  ? IconButton(
                      tooltip: t('searchUi.clear', defaultValue: 'Clear'),
                      onPressed: session.clear,
                      icon: const Icon(Icons.clear),
                    )
                  : null,
            ),
          ),
        ),
        ?afterField,
        Wrap(
          spacing: MoleculeTheme.of(context).smallGap,
          children: [
            if (!session.active)
              for (final example in examples)
                ActionChip(
                  label: Text(example),
                  onPressed: () => session.setQuery(example),
                ),
            for (final (i, filter) in session.parsed.filters.indexed)
              InputChip(
                label: Text('${filter.field}: ${filter.values.join(', ')}'),
                onDeleted: () => session.removeFilter(i),
              ),
          ],
        ),
      ],
    ),
  );
}

class QuickSearchDialog<T extends SearchDoc> extends StatelessWidget {
  const QuickSearchDialog({
    super.key,
    required this.session,
    required this.view,
    required this.placeholder,
    required this.emptyText,
    this.examples = const [],
    this.idleText,
  });
  final SearchSession<T> session;
  final SearchResultView Function(T) view;
  final String placeholder, emptyText;
  final String? idleText;
  final List<String> examples;
  @override
  Widget build(BuildContext context) => Dialog(
    child: Padding(
      padding: EdgeInsets.all(MoleculeTheme.of(context).gap),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: SearchBox(
                  session: session,
                  placeholder: placeholder,
                  examples: examples,
                  autofocus: true,
                ),
              ),
              IconButton(
                onPressed: () => Navigator.of(context).pop(),
                tooltip: t('searchUi.close', defaultValue: 'Close'),
                icon: const Icon(Icons.close),
              ),
            ],
          ),
          Flexible(
            child: ListenableBuilder(
              listenable: session,
              builder: (_, _) => !session.active && idleText != null
                  ? Text(idleText!)
                  : SearchResults(
                      session: session,
                      view: view,
                      emptyText: emptyText,
                    ),
            ),
          ),
        ],
      ),
    ),
  );
}
