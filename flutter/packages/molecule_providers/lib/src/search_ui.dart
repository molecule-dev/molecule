import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'search_query.dart';
import 'search_session.dart';

/// A key cap badge for keyboard shortcut hints (e.g. `/`, `↵`, `esc`, `⌘K`).
class Kbd extends StatelessWidget {
  const Kbd(this.label, {super.key, this.style});

  final String label;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final tokens = MoleculeTheme.of(context);
    return Semantics(
      label: label,
      child: Container(
        padding: EdgeInsets.symmetric(
          horizontal: tokens.smallGap,
          vertical: tokens.smallGap / 3,
        ),
        decoration: BoxDecoration(
          color: colors.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(tokens.smallGap / 2),
          border: Border.all(color: colors.outlineVariant),
        ),
        child: Text(
          label,
          style: (theme.textTheme.labelSmall ?? const TextStyle(fontSize: 11))
              .copyWith(fontFamily: 'monospace', color: colors.onSurfaceVariant)
              .merge(style),
        ),
      ),
    );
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
    required SearchSession<T> this.session,
    required this.view,
    required this.emptyText,
    this.action,
    this.renderLink,
    this.loading = false,
  }) : hits = null,
       activeIndex = -1,
       onActivate = null,
       onOpen = null,
       onPrefetch = null;

  const SearchResults.controlled({
    super.key,
    required List<SessionHit<T>> this.hits,
    required this.view,
    required this.activeIndex,
    required ValueChanged<T> this.onOpen,
    required this.emptyText,
    this.onActivate,
    this.onPrefetch,
    this.action,
    this.renderLink,
    this.loading = false,
  }) : session = null;

  final SearchSession<T>? session;
  final List<SessionHit<T>>? hits;
  final int activeIndex;
  final ValueChanged<int>? onActivate;
  final ValueChanged<T>? onOpen;
  final ValueChanged<T>? onPrefetch;
  final SearchResultView Function(T doc) view;
  final Widget Function(T doc)? action;
  final Widget Function(SearchResultView, Widget, VoidCallback)? renderLink;
  final String emptyText;
  final bool loading;

  Widget _buildBody(
    BuildContext context,
    List<SessionHit<T>> items,
    int currentActive,
    void Function(int index) activate,
    void Function(int index, T doc) open,
    ValueChanged<T>? prefetch,
  ) {
    if (loading) {
      return Semantics(
        liveRegion: true,
        label: t('searchUi.loading', defaultValue: 'Searching…'),
        child: const Padding(
          padding: EdgeInsets.symmetric(vertical: 12),
          child: LinearProgressIndicator(),
        ),
      );
    }
    if (items.isEmpty) {
      return Semantics(liveRegion: true, child: Text(emptyText));
    }
    final activeAnnouncement =
        currentActive >= 0 && currentActive < items.length
        ? t(
            'searchUi.activeResult',
            values: {
              'title': view(items[currentActive].hit.doc).title,
              'position': currentActive + 1,
              'count': items.length,
            },
            defaultValue: '{{title}}, {{position}} of {{count}}',
          )
        : '';
    final monoStyle = DefaultTextStyle.of(context).style
        .copyWith(fontFamily: 'monospace');
    return Semantics(
      container: true,
      label: t('searchUi.results', defaultValue: 'Search results'),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Flexible(
            child: ListView.builder(
              shrinkWrap: true,
              itemCount: items.length,
              itemBuilder: (context, i) {
                final result = items[i];
                final doc = result.hit.doc;
                final display = view(doc);
                void handleOpen() => open(i, doc);
                final titleWidget = Highlight(display.title, result.hit.terms);
                final tile = ListTile(
                  key: ValueKey(result.hit.id),
                  selected: i == currentActive,
                  onTap: renderLink == null ? handleOpen : null,
                  title: display.mono
                      ? DefaultTextStyle.merge(
                          style: monoStyle,
                          child: titleWidget,
                        )
                      : titleWidget,
                  subtitle: Wrap(
                    spacing: MoleculeTheme.of(context).smallGap,
                    children: [
                      if (display.description != null)
                        Highlight(display.description!, result.hit.terms),
                      for (final label in display.meta) Text(label),
                      if (result.related)
                        Tooltip(
                          message: t(
                            'searchUi.relatedTitle',
                            defaultValue: 'Matches the meaning of your search, not its words',
                          ),
                          child: Text(
                            t('searchUi.related', defaultValue: 'related'),
                          ),
                        ),
                    ],
                  ),
                  trailing: action?.call(doc),
                );
                return MouseRegion(
                  onEnter: (_) {
                    activate(i);
                    prefetch?.call(doc);
                  },
                  child: renderLink?.call(display, tile, handleOpen) ?? tile,
                );
              },
            ),
          ),
          if (activeAnnouncement.isNotEmpty)
            ExcludeSemantics(
              excluding: false,
              child: SizedBox(
                height: 0,
                width: 0,
                child: Semantics(liveRegion: true, label: activeAnnouncement),
              ),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final bound = session;
    if (bound != null) {
      return ListenableBuilder(
        listenable: bound,
        builder: (context, _) => _buildBody(
          context,
          bound.hits,
          bound.activeIndex,
          bound.activate,
          (i, _) => bound.open(i),
          bound.prefetch,
        ),
      );
    }
    return _buildBody(
      context,
      hits ?? const [],
      activeIndex,
      (i) => onActivate?.call(i),
      (_, doc) => onOpen?.call(doc),
      onPrefetch,
    );
  }
}

class SearchBox<T extends SearchDoc> extends StatefulWidget {
  const SearchBox({
    super.key,
    required SearchSession<T> this.session,
    required this.placeholder,
    this.label,
    this.examples = const [],
    this.autofocus = false,
    this.afterField,
    this.shortcut = '/',
    this.showCount = false,
  }) : value = null,
       onChanged = null,
       onKeyEvent = null,
       controller = null,
       focusNode = null,
       count = null,
       filters = const [],
       onRemoveFilter = null,
       onClear = null;

  const SearchBox.controlled({
    super.key,
    required String this.value,
    required ValueChanged<String> this.onChanged,
    required this.placeholder,
    this.onKeyEvent,
    this.controller,
    this.focusNode,
    this.label,
    this.count,
    this.filters = const [],
    this.onRemoveFilter,
    this.onClear,
    this.examples = const [],
    this.shortcut = '/',
    this.autofocus = false,
    this.afterField,
  }) : session = null,
       showCount = true;

  final SearchSession<T>? session;
  final String? value;
  final ValueChanged<String>? onChanged;
  final FocusOnKeyEventCallback? onKeyEvent;
  final TextEditingController? controller;
  final FocusNode? focusNode;
  final String placeholder;
  final String? label;
  final int? count;
  final List<SearchFilter> filters;
  final ValueChanged<int>? onRemoveFilter;
  final VoidCallback? onClear;
  final List<String> examples;
  final String? shortcut;
  final bool autofocus;
  final Widget? afterField;
  final bool showCount;

  @override
  State<SearchBox<T>> createState() => _SearchBoxState<T>();
}

class _SearchBoxState<T extends SearchDoc> extends State<SearchBox<T>> {
  TextEditingController? _ownedController;
  FocusNode? _ownedFocus;
  bool _focused = false;

  TextEditingController get _controller {
    if (widget.session != null) return widget.session!.input;
    if (widget.controller != null) return widget.controller!;
    return _ownedController ??= TextEditingController(text: widget.value ?? '');
  }

  FocusNode get _focusNode {
    if (widget.session != null) return widget.session!.focusNode;
    if (widget.focusNode != null) return widget.focusNode!;
    return _ownedFocus ??= FocusNode();
  }

  void _onFocusChanged() {
    if (!mounted) return;
    final next = _focusNode.hasFocus;
    if (next != _focused) setState(() => _focused = next);
  }

  @override
  void initState() {
    super.initState();
    _focusNode.addListener(_onFocusChanged);
    _focused = _focusNode.hasFocus;
  }

  @override
  void didUpdateWidget(SearchBox<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.session == null &&
        widget.controller == null &&
        widget.value != null &&
        _ownedController != null &&
        _ownedController!.text != widget.value) {
      _ownedController!.value = TextEditingValue(
        text: widget.value!,
        selection: TextSelection.collapsed(offset: widget.value!.length),
      );
    }
    final oldNode =
        oldWidget.session?.focusNode ?? oldWidget.focusNode ?? _ownedFocus;
    final newNode = _focusNode;
    if (!identical(oldNode, newNode)) {
      oldNode?.removeListener(_onFocusChanged);
      newNode.addListener(_onFocusChanged);
      _focused = newNode.hasFocus;
    }
  }

  @override
  void dispose() {
    _focusNode.removeListener(_onFocusChanged);
    _ownedController?.dispose();
    _ownedFocus?.dispose();
    super.dispose();
  }

  Widget _buildBox(
    BuildContext context, {
    required String query,
    required bool active,
    required List<SearchFilter> filters,
    required int? hitCount,
    required ValueChanged<String> onChanged,
    required VoidCallback? onClear,
    required ValueChanged<int>? onRemoveFilter,
    required FocusOnKeyEventCallback? onKeyEvent,
  }) {
    final tokens = MoleculeTheme.of(context);
    final showHitCount = hitCount != null && active;
    final showShortcut =
        widget.shortcut != null &&
        widget.shortcut!.isNotEmpty &&
        query.isEmpty &&
        !_focused;
    final helpTooltip = widget.examples.isNotEmpty
        ? '${t('searchUi.syntax', defaultValue: 'Narrow with a field, quote a phrase, or exclude a word:')} '
              '${[...widget.examples, t('searchUi.examplePhrase', defaultValue: '"exact phrase"'), t('searchUi.exampleExcluded', defaultValue: '-word')].join(' · ')}'
        : null;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Focus(
          canRequestFocus: false,
          onKeyEvent: onKeyEvent,
          child: TextField(
            controller: _controller,
            focusNode: _focusNode,
            autofocus: widget.autofocus,
            onChanged: onChanged,
            decoration: InputDecoration(
              prefixIcon: const Icon(Icons.search),
              labelText:
                  widget.label ??
                  t('searchUi.dialogLabel', defaultValue: 'Search'),
              hintText: widget.placeholder,
              suffixIcon: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (helpTooltip != null)
                    Tooltip(
                      message: helpTooltip,
                      child: IconButton(
                        tooltip: t(
                          'searchUi.help',
                          defaultValue: 'Search tips',
                        ),
                        onPressed: () => _focusNode.requestFocus(),
                        icon: const Icon(Icons.help_outline, size: 18),
                      ),
                    ),
                  if (query.isNotEmpty && onClear != null)
                    IconButton(
                      tooltip: t('searchUi.clear', defaultValue: 'Clear'),
                      onPressed: () {
                        onClear();
                        _focusNode.requestFocus();
                      },
                      icon: const Icon(Icons.clear),
                    ),
                  if (showShortcut)
                    Padding(
                      padding: EdgeInsets.only(right: tokens.smallGap),
                      child: Kbd(widget.shortcut!),
                    ),
                ],
              ),
            ),
          ),
        ),
        if (widget.afterField != null) widget.afterField!,
        if ((!active && widget.examples.isNotEmpty) ||
            filters.isNotEmpty ||
            showHitCount)
          Padding(
            padding: EdgeInsets.only(top: tokens.smallGap),
            child: Wrap(
              spacing: tokens.smallGap,
              runSpacing: tokens.smallGap / 2,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                if (!active)
                  for (final example in widget.examples)
                    ActionChip(
                      label: Text(example),
                      onPressed: () => onChanged(example),
                    ),
                for (final (i, filter) in filters.indexed)
                  InputChip(
                    label: Text(
                      '${filter.negate ? '−' : ''}${filter.field}: ${filter.values.join(', ')}',
                    ),
                    onDeleted: onRemoveFilter == null
                        ? null
                        : () => onRemoveFilter(i),
                  ),
                if (showHitCount)
                  Text(
                    t(
                      'searchUi.count',
                      values: {'count': hitCount},
                      defaultValue: '{{count}} results',
                    ),
                  ),
              ],
            ),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final bound = widget.session;
    if (bound != null) {
      return ListenableBuilder(
        listenable: bound,
        builder: (context, _) => _buildBox(
          context,
          query: bound.query,
          active: bound.active,
          filters: bound.parsed.filters,
          hitCount: widget.showCount ? bound.hits.length : null,
          onChanged: bound.setQuery,
          onClear: bound.clear,
          onRemoveFilter: bound.removeFilter,
          onKeyEvent: bound.handleKey,
        ),
      );
    }
    final text = widget.value ?? '';
    return _buildBox(
      context,
      query: text,
      active: text.trim().isNotEmpty,
      filters: widget.filters,
      hitCount: widget.count,
      onChanged: widget.onChanged ?? (_) {},
      onClear: widget.onClear,
      onRemoveFilter: widget.onRemoveFilter,
      onKeyEvent: widget.onKeyEvent,
    );
  }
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
    this.label,
    this.onClose,
    this.renderLink,
    this.recentDocs = const [],
    this.recentLabel,
    this.browseDocs = const [],
    this.browseLabel,
    this.loading = false,
  });

  final SearchSession<T> session;
  final SearchResultView Function(T) view;
  final String placeholder, emptyText;
  final String? idleText, label, recentLabel, browseLabel;
  final List<String> examples;
  final VoidCallback? onClose;
  final Widget Function(SearchResultView, Widget, VoidCallback)? renderLink;
  final List<T> recentDocs;
  final List<T> browseDocs;
  final bool loading;

  static Future<void> show<T extends SearchDoc>(
    BuildContext context, {
    required SearchSession<T> session,
    required SearchResultView Function(T) view,
    required String placeholder,
    required String emptyText,
    List<String> examples = const [],
    String? idleText,
    String? label,
    List<T> recentDocs = const [],
    String? recentLabel,
    List<T> browseDocs = const [],
    String? browseLabel,
  }) => showDialog<void>(
    context: context,
    builder: (dialogContext) => QuickSearchDialog<T>(
      session: session,
      view: view,
      placeholder: placeholder,
      emptyText: emptyText,
      examples: examples,
      idleText: idleText,
      label: label,
      recentDocs: recentDocs,
      recentLabel: recentLabel,
      browseDocs: browseDocs,
      browseLabel: browseLabel,
      onClose: () => Navigator.of(dialogContext).pop(),
    ),
  );

  Widget _buildSection(BuildContext context, String heading, List<T> docs) {
    final theme = Theme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: EdgeInsets.symmetric(
            vertical: MoleculeTheme.of(context).smallGap / 2,
          ),
          child: Text(heading, style: theme.textTheme.labelMedium),
        ),
        for (final doc in docs)
          Builder(
            builder: (context) {
              final display = view(doc);
              return ListTile(
                dense: true,
                title: Text(display.title),
                subtitle: display.description == null
                    ? null
                    : Text(display.description!),
                onTap: () => session.openDoc(doc),
              );
            },
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final close = onClose ?? () => Navigator.of(context).maybePop();
    return Semantics(
      namesRoute: true,
      label: label ?? t('searchUi.dialogLabel', defaultValue: 'Search'),
      child: Dialog(
        child: Padding(
          padding: EdgeInsets.all(tokens.gap),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Expanded(
                    child: SearchBox<T>(
                      session: session,
                      placeholder: placeholder,
                      label: label,
                      examples: examples,
                      autofocus: true,
                      shortcut: null,
                      showCount: true,
                    ),
                  ),
                  IconButton(
                    onPressed: close,
                    tooltip: t('searchUi.close', defaultValue: 'Close'),
                    icon: const Icon(Icons.close),
                  ),
                ],
              ),
              Flexible(
                child: ListenableBuilder(
                  listenable: session,
                  builder: (context, _) {
                    if (!session.active) {
                      if (recentDocs.isNotEmpty || browseDocs.isNotEmpty) {
                        return SingleChildScrollView(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              if (recentDocs.isNotEmpty)
                                _buildSection(
                                  context,
                                  recentLabel ??
                                      t(
                                        'searchUi.recent',
                                        defaultValue: 'Recent',
                                      ),
                                  recentDocs,
                                ),
                              if (browseDocs.isNotEmpty)
                                _buildSection(
                                  context,
                                  browseLabel ??
                                      t(
                                        'searchUi.browse',
                                        defaultValue: 'Browse',
                                      ),
                                  browseDocs,
                                ),
                            ],
                          ),
                        );
                      }
                      if (idleText != null) return Text(idleText!);
                    }
                    return SearchResults<T>(
                      session: session,
                      view: view,
                      emptyText: emptyText,
                      renderLink: renderLink,
                      loading: loading,
                    );
                  },
                ),
              ),
              Padding(
                padding: EdgeInsets.only(top: tokens.smallGap),
                child: Wrap(
                  spacing: tokens.smallGap,
                  runSpacing: tokens.smallGap / 2,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    const Kbd('↑'),
                    const Kbd('↓'),
                    const Kbd('↵'),
                    const Kbd('esc'),
                    Text(
                      t(
                        'searchUi.dialogKeys',
                        defaultValue: 'The arrow keys move through the results, Enter opens one, Escape closes.',
                      ),
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Wraps a subtree with a `Cmd+K` / `Ctrl+K` shortcut that opens [QuickSearchDialog].
class QuickSearchShortcut<T extends SearchDoc> extends StatelessWidget {
  const QuickSearchShortcut({
    super.key,
    required this.session,
    required this.view,
    required this.placeholder,
    required this.emptyText,
    required this.child,
    this.examples = const [],
    this.idleText,
    this.label,
    this.recentDocs = const [],
    this.browseDocs = const [],
    this.enabled = true,
  });

  final SearchSession<T> session;
  final SearchResultView Function(T) view;
  final String placeholder, emptyText;
  final Widget child;
  final List<String> examples;
  final String? idleText, label;
  final List<T> recentDocs, browseDocs;
  final bool enabled;

  void _open(BuildContext context) {
    if (!enabled) return;
    QuickSearchDialog.show<T>(
      context,
      session: session,
      view: view,
      placeholder: placeholder,
      emptyText: emptyText,
      examples: examples,
      idleText: idleText,
      label: label,
      recentDocs: recentDocs,
      browseDocs: browseDocs,
    );
  }

  @override
  Widget build(BuildContext context) => CallbackShortcuts(
    bindings: {
      const SingleActivator(LogicalKeyboardKey.keyK, meta: true): () =>
          _open(context),
      const SingleActivator(LogicalKeyboardKey.keyK, control: true): () =>
          _open(context),
    },
    child: Focus(autofocus: true, child: child),
  );
}
