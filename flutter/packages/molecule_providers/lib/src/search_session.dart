import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

import 'search.dart';
import 'search_query.dart';
import 'storage.dart';

export 'search_ui.dart';

/// What the address bar's hash says about the search.
typedef HashQuery = ({String query, bool legacy});

/// How [writeHashQuery] updates history.
enum HashWriteMode { replace, push }

/// Platform-neutral hash location abstraction for `#q=...` URL sync.
abstract interface class HashLocation {
  String get hash;
  VoidCallback listen(VoidCallback onChange);
  void replaceHash(String hash);
  void pushHash(String hash);
}

/// In-memory [HashLocation] with Back/Forward history stack for VM & app sync.
class ValueHashLocation extends ChangeNotifier implements HashLocation {
  ValueHashLocation([String initialHash = ''])
    : _history = [initialHash],
      _index = 0;

  final List<String> _history;
  int _index;

  @override
  String get hash => _history[_index];

  bool get canGoBack => _index > 0;
  bool get canGoForward => _index < _history.length - 1;
  List<String> get history => List.unmodifiable(_history);

  @override
  VoidCallback listen(VoidCallback onChange) {
    addListener(onChange);
    return () => removeListener(onChange);
  }

  @override
  void replaceHash(String next) {
    if (_history[_index] == next) return;
    _history[_index] = next;
  }

  @override
  void pushHash(String next) {
    if (_history[_index] == next) return;
    if (_index < _history.length - 1) {
      _history.removeRange(_index + 1, _history.length);
    }
    _history.add(next);
    _index++;
  }

  /// Simulates an external hash edit (such as a link click or manual edit).
  void navigateHash(String next) {
    if (_history[_index] == next) return;
    pushHash(next);
    notifyListeners();
  }

  /// Navigates back in hash history and notifies listeners.
  bool back() {
    if (!canGoBack) return false;
    _index--;
    notifyListeners();
    return true;
  }

  /// Navigates forward in hash history and notifies listeners.
  bool forward() {
    if (!canGoForward) return false;
    _index++;
    notifyListeners();
    return true;
  }
}

/// Reads the search query from a URL hash: `#q=...` is decoded directly;
/// a plain anchor (`#auth`) becomes `<legacyField>:auth` when [legacyField] is set.
HashQuery readHashQuery(String hash, {String? legacyField}) {
  final raw = hash.startsWith('#') ? hash.substring(1) : hash;
  if (raw.isEmpty) return (query: '', legacy: false);
  if (raw.startsWith('q=')) {
    try {
      final decoded = Uri.decodeComponent(
        raw.substring(2).replaceAll('+', ' '),
      );
      return (query: decoded, legacy: false);
    } catch (_) {
      return (query: '', legacy: false);
    }
  }
  if (raw.contains('=') || legacyField == null || legacyField.isEmpty) {
    return (query: '', legacy: false);
  }
  String anchor;
  try {
    anchor = Uri.decodeComponent(raw).trim();
  } catch (_) {
    return (query: '', legacy: false);
  }
  if (anchor.isEmpty) return (query: '', legacy: false);
  return (query: '$legacyField:$anchor', legacy: true);
}

/// Formats the URL hash for [query], or `''` for blank text.
String hashForQuery(String query) =>
    query.trim().isNotEmpty ? '#q=${Uri.encodeComponent(query)}' : '';

/// Writes [query] to [location] using [mode] (`replace` by default, or `push`).
void writeHashQuery(
  String query, {
  required HashLocation location,
  HashWriteMode mode = HashWriteMode.replace,
}) {
  final next = hashForQuery(query);
  if (location.hash == next) return;
  if (mode == HashWriteMode.push) {
    location.pushHash(next);
  } else {
    location.replaceHash(next);
  }
}

final _nonWord = RegExp(r'[^\p{L}\p{N}]+', unicode: true);

/// Returns distinct Unicode-aware lower-cased words from [parsed]'s free text and phrases.
List<String> wordsOf(SearchQuery parsed) {
  final combined = [parsed.text, ...parsed.phrases].join(' ').toLowerCase();
  final seen = <String>{};
  final words = <String>[];
  for (final token in combined.split(_nonWord)) {
    if (token.isNotEmpty && seen.add(token)) words.add(token);
  }
  return words;
}

/// Headless controller that builds a [ClientIndex] once per `docs` list identity.
class ClientSearchIndexController<T extends SearchDoc> extends ChangeNotifier {
  ClientSearchIndexController({
    List<T>? docs,
    required SearchOptions<T> options,
    ClientSearchProvider? provider,
  }) : _docs = docs,
       _options = options,
       _provider = provider {
    _rebuild();
  }

  List<T>? _docs;
  SearchOptions<T> _options;
  ClientSearchProvider? _provider;
  ClientIndex<T>? _index;
  int _buildCount = 0;

  List<T>? get docs => _docs;
  SearchOptions<T> get options => _options;
  ClientIndex<T>? get index => _index;
  int get buildCount => _buildCount;

  ClientSearchProvider? _resolveProvider() =>
      _provider ?? get(clientSearchBond);

  void _rebuild() {
    final provider = _resolveProvider();
    final source = _docs;
    if (source == null || provider == null) {
      _index = null;
      return;
    }
    _index = provider.createIndex<T>(source, _options);
    _buildCount++;
  }

  /// Updates the source documents. Only rebuilds when [next] has a different
  /// list identity (matching React's `useClientSearchIndex` contract).
  void update(
    List<T>? next, {
    SearchOptions<T>? options,
    ClientSearchProvider? provider,
  }) {
    final providerChanged = provider != null && !identical(provider, _provider);
    if (provider != null) _provider = provider;
    final docsChanged = !identical(next, _docs);
    if (!docsChanged && !providerChanged) return;
    _docs = next;
    if (options != null) _options = options;
    _rebuild();
    notifyListeners();
  }

  /// Forces a rebuild of the index with current docs and options.
  void rebuild({SearchOptions<T>? options}) {
    if (options != null) _options = options;
    _rebuild();
    notifyListeners();
  }
}

/// Headless reactive search controller over a [ClientIndex].
class ClientSearchController<T extends SearchDoc> extends ChangeNotifier {
  ClientSearchController({
    ClientIndex<T>? index,
    String initialQuery = '',
    this.limit = 50,
    this.debounce = Duration.zero,
    this.browseMode = true,
  }) : _index = index,
       _query = initialQuery,
       _applied = initialQuery {
    _recompute();
  }

  ClientIndex<T>? _index;
  final int limit;
  final Duration debounce;
  final bool browseMode;

  String _query;
  String _applied;
  SearchQuery _parsed = const SearchQuery('');
  List<SearchHit<T>> _hits = const [];
  Timer? _timer;
  bool _pending = false;

  ClientIndex<T>? get index => _index;
  String get query => _query;
  String get appliedQuery => _applied;
  SearchQuery get parsed => _parsed;
  List<SearchHit<T>> get hits => _hits;
  bool get active => _query.trim().isNotEmpty;
  bool get ranked =>
      _parsed.text.trim().isNotEmpty || _parsed.phrases.isNotEmpty;
  bool get pending => _pending;

  void _recompute() {
    final idx = _index;
    final filterFields = idx?.options.filterFields;
    _parsed = parseQuery(_query, filterFields: filterFields, limit: limit);
    if (idx == null) {
      _hits = const [];
      return;
    }
    if (!browseMode && _applied.trim().isEmpty) {
      _hits = const [];
      return;
    }
    final q = parseQuery(_applied, filterFields: filterFields, limit: limit);
    _hits = idx.query(q);
  }

  void setQuery(String next) {
    _query = next;
    _timer?.cancel();
    if (debounce <= Duration.zero) {
      _applied = next;
      _pending = false;
      _recompute();
      notifyListeners();
      return;
    }
    _pending = true;
    _parsed = parseQuery(
      next,
      filterFields: _index?.options.filterFields,
      limit: limit,
    );
    notifyListeners();
    _timer = Timer(debounce, () {
      _applied = _query;
      _pending = false;
      _recompute();
      notifyListeners();
    });
  }

  void setIndex(ClientIndex<T>? next) {
    if (identical(_index, next)) return;
    _index = next;
    _recompute();
    notifyListeners();
  }

  void clear() => setQuery('');

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }
}

/// Starts with [initial] docs and lazily switches to the fuller set from [load]
/// once it resolves. Failed loads silently keep [initial]; stale loads never
/// overwrite a newer [initial] set.
class LazyDocsController<T> extends ChangeNotifier {
  LazyDocsController({
    required List<T> initial,
    required Future<List<T>> Function() load,
    this.idleDelay = const Duration(milliseconds: 300),
  }) : _initial = initial,
       _load = load {
    _schedule();
  }

  List<T> _initial;
  Future<List<T>> Function() _load;
  final Duration idleDelay;

  List<T>? _loadedFor;
  List<T>? _loadedDocs;
  bool _loading = false;
  Object? _lastError;
  Timer? _timer;
  int _generation = 0;
  bool _disposed = false;

  List<T> get docs => identical(_loadedFor, _initial) && _loadedDocs != null
      ? _loadedDocs!
      : _initial;

  bool get isLoaded => identical(_loadedFor, _initial) && _loadedDocs != null;
  bool get isLoading => _loading;
  Object? get lastError => _lastError;

  void _schedule() {
    _timer?.cancel();
    final gen = ++_generation;
    final anchor = _initial;
    final loader = _load;

    void run() {
      if (_disposed || gen != _generation) return;
      _loading = true;
      notifyListeners();
      loader().then(
        (rich) {
          if (_disposed || gen != _generation || !identical(_initial, anchor)) {
            return;
          }
          _loading = false;
          _lastError = null;
          _loadedFor = anchor;
          _loadedDocs = rich;
          notifyListeners();
        },
        onError: (Object error, StackTrace _) {
          if (_disposed || gen != _generation) return;
          _loading = false;
          _lastError = error;
          notifyListeners();
        },
      );
    }

    if (idleDelay <= Duration.zero) {
      Future.microtask(run);
    } else {
      _timer = Timer(idleDelay, run);
    }
  }

  /// Replaces the initial document set and schedules a fresh background load
  /// when the list identity changes.
  void update(List<T> nextInitial, {Future<List<T>> Function()? load}) {
    if (load != null) _load = load;
    if (identical(nextInitial, _initial)) return;
    _initial = nextInitial;
    _loadedFor = null;
    _loadedDocs = null;
    _lastError = null;
    notifyListeners();
    _schedule();
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    _timer?.cancel();
    super.dispose();
  }
}

/// Headless keyboard list navigation controller (ArrowUp/Down, Home/End,
/// Enter, optional Tab, Escape) with automatic count clamping.
class ListNavigationController extends ChangeNotifier {
  ListNavigationController({
    required int count,
    this.onSelect,
    this.onEscape,
    this.loop = true,
    int initialIndex = -1,
    this.homeEnd,
    this.selectOnTab = false,
    this.selectFirstOnEnter = false,
    this.isMultiline = false,
  }) : _count = count,
       _activeIndex = _clampToCount(initialIndex, count);

  int _count;
  int _activeIndex;
  ValueChanged<int>? onSelect;
  VoidCallback? onEscape;
  final bool loop;
  final bool? homeEnd;
  final bool selectOnTab;
  final bool selectFirstOnEnter;
  final bool isMultiline;

  int get count => _count;
  int get activeIndex => _activeIndex;

  static int _clampToCount(int index, int count) =>
      index >= count ? (count > 0 ? count - 1 : -1) : index;

  void setCount(int next) {
    if (_count == next) return;
    _count = next;
    final clamped = _clampToCount(_activeIndex, next);
    if (clamped != _activeIndex) {
      _activeIndex = clamped;
    }
    notifyListeners();
  }

  void setActiveIndex(int index) {
    final next = index < 0 ? -1 : _clampToCount(index, _count);
    if (next == _activeIndex) return;
    _activeIndex = next;
    notifyListeners();
  }

  void reset() => setActiveIndex(-1);

  int _resolveSelectIndex() {
    if (_activeIndex >= 0 && _activeIndex < _count) return _activeIndex;
    if (selectFirstOnEnter && _count > 0) return 0;
    return -1;
  }

  KeyEventResult handleKey(FocusNode _, KeyEvent event) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    final keyboard = HardwareKeyboard.instance;
    if (keyboard.isAltPressed ||
        keyboard.isControlPressed ||
        keyboard.isMetaPressed) {
      return KeyEventResult.ignored;
    }
    final allowHomeEnd = homeEnd ?? !isMultiline;
    switch (event.logicalKey) {
      case LogicalKeyboardKey.arrowDown:
        if (_count <= 0) return KeyEventResult.ignored;
        final next = _activeIndex + 1 >= _count
            ? (loop ? 0 : _count - 1)
            : _activeIndex + 1;
        setActiveIndex(next);
        return KeyEventResult.handled;
      case LogicalKeyboardKey.arrowUp:
        if (_count <= 0) return KeyEventResult.ignored;
        final next = _activeIndex <= 0
            ? (loop ? _count - 1 : 0)
            : _activeIndex - 1;
        setActiveIndex(next);
        return KeyEventResult.handled;
      case LogicalKeyboardKey.home:
        if (_count <= 0 || !allowHomeEnd) return KeyEventResult.ignored;
        setActiveIndex(0);
        return KeyEventResult.handled;
      case LogicalKeyboardKey.end:
        if (_count <= 0 || !allowHomeEnd) return KeyEventResult.ignored;
        setActiveIndex(_count - 1);
        return KeyEventResult.handled;
      case LogicalKeyboardKey.enter:
        if (event is! KeyDownEvent) return KeyEventResult.ignored;
        final target = _resolveSelectIndex();
        if (target >= 0 && onSelect != null) {
          onSelect!(target);
          return KeyEventResult.handled;
        }
        return KeyEventResult.ignored;
      case LogicalKeyboardKey.tab:
        if (!selectOnTab || keyboard.isShiftPressed) {
          return KeyEventResult.ignored;
        }
        final target = _resolveSelectIndex();
        if (target >= 0 && onSelect != null) {
          onSelect!(target);
          return KeyEventResult.handled;
        }
        return KeyEventResult.ignored;
      case LogicalKeyboardKey.escape:
        if (onEscape != null) {
          onEscape!();
          return KeyEventResult.handled;
        }
        return KeyEventResult.ignored;
      default:
        return KeyEventResult.ignored;
    }
  }
}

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
    this.prefetchDelay = Duration.zero,
    this.augment,
    this.augmentWithSignal,
    this.augmentWhen,
    this.augmentDelay = const Duration(milliseconds: 250),
    this.storage,
    this.rememberKey,
    this.rememberFor = const Duration(minutes: 30),
    this.location,
    this.hashLocation,
    this.syncUrl,
    this.legacyHashField,
    this.browseMode = false,
    this.browseDocs,
    this.onEscape,
  }) {
    location?.addListener(_locationChanged);
    if (_shouldSyncHash) {
      final hashLoc = hashLocation!;
      _stopHash = hashLoc.listen(_hashChanged);
      final initial = readHashQuery(hashLoc.hash, legacyField: legacyHashField);
      if (initial.legacy) {
        writeHashQuery(
          initial.query,
          location: hashLoc,
          mode: HashWriteMode.replace,
        );
      }
      _committedHashQuery = initial.query;
      if (initial.query.isNotEmpty) {
        _touched = true;
        setQuery(initial.query);
        return;
      }
    }
    if (location?.value.isNotEmpty == true) {
      _touched = true;
      setQuery(location!.value);
    } else if (storage != null && rememberKey != null) {
      if (browseMode) _applyBrowseHits();
      unawaited(_restore());
    } else if (browseMode) {
      _applyBrowseHits();
    }
  }

  final ClientIndex<T> index;
  final ValueChanged<T> onOpen;
  final ValueChanged<T>? prefetch;
  final Duration prefetchDelay;
  final int limit;
  final Duration augmentDelay, rememberFor;
  final Future<List<T>> Function(SearchQuery)? augment;
  final Future<List<T>?> Function(SearchQuery, Cancellation)? augmentWithSignal;
  final bool Function(SearchQuery)? augmentWhen;
  final StorageProvider? storage;
  final String? rememberKey;
  final ValueNotifier<String>? location;
  final HashLocation? hashLocation;
  final bool? syncUrl;
  final String? legacyHashField;
  final bool browseMode;
  final List<T>? browseDocs;
  final VoidCallback? onEscape;
  final input = TextEditingController();
  final focusNode = FocusNode();

  int _epoch = 0;
  int activeIndex = -1;
  String query = '';
  List<SessionHit<T>> hits = const [];
  SearchQuery parsed = const SearchQuery('');
  bool _touched = false;
  bool _workingHash = false;
  String _committedHashQuery = '';
  VoidCallback? _stopHash;
  Cancellation? _augmentCancel;
  Timer? _timer, _mirror, _prefetchTimer;

  bool get _shouldSyncHash => hashLocation != null && (syncUrl ?? true);
  bool get active => query.trim().isNotEmpty;
  bool get ranked => parsed.text.trim().isNotEmpty || parsed.phrases.isNotEmpty;

  void _applyBrowseHits() {
    final featured = browseDocs;
    if (featured != null) {
      hits = featured
          .take(limit)
          .map(
            (doc) => SessionHit<T>((
              id: doc[index.options.idField].toString(),
              score: 0.0,
              doc: doc,
              terms: const <String>[],
              fields: const <String>[],
            )),
          )
          .toList();
    } else {
      hits = index
          .query(SearchQuery('', limit: limit))
          .map((hit) => SessionHit<T>(hit))
          .toList();
    }
  }

  void _locationChanged() {
    if (location!.value != query) setQuery(location!.value);
  }

  void _hashChanged() {
    final hashLoc = hashLocation;
    if (hashLoc == null) return;
    final next = readHashQuery(hashLoc.hash, legacyField: legacyHashField);
    if (next.legacy) {
      writeHashQuery(
        next.query,
        location: hashLoc,
        mode: HashWriteMode.replace,
      );
    }
    _committedHashQuery = next.query;
    _workingHash = false;
    _touched = true;
    if (next.query != query) setQuery(next.query);
  }

  Future<void> _restore() async {
    try {
      final raw = await storage!.read(rememberKey!);
      if (raw == null || _epoch != 0 || _touched) return;
      final saved = jsonDecode(raw) as Map<String, dynamic>;
      final age = DateTime.now().millisecondsSinceEpoch - (saved['at'] as int);
      if (age <= rememberFor.inMilliseconds) setQuery(saved['q'] as String);
    } catch (_) {
      return;
    }
  }

  Future<void> _persist() async {
    if (location != null && location!.value != query) location!.value = query;
    if (_shouldSyncHash && query != _committedHashQuery) {
      writeHashQuery(
        query,
        location: hashLocation!,
        mode: _workingHash ? HashWriteMode.replace : HashWriteMode.push,
      );
      _workingHash = true;
    }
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

  /// Commits the current search to URL history so Back returns here.
  void commit() {
    if (_shouldSyncHash) {
      writeHashQuery(
        query,
        location: hashLocation!,
        mode: HashWriteMode.replace,
      );
    }
    _committedHashQuery = query;
    _workingHash = false;
  }

  /// Focuses the input field and selects all text.
  void focus() {
    focusNode.requestFocus();
    input.selection = TextSelection(
      baseOffset: 0,
      extentOffset: input.text.length,
    );
  }

  void setQuery(String text) {
    _touched = true;
    final epoch = ++_epoch;
    _timer?.cancel();
    _mirror?.cancel();
    _prefetchTimer?.cancel();
    _augmentCancel?.abort();
    _augmentCancel = null;
    if (input.text != text) {
      input.value = TextEditingValue(
        text: text,
        selection: TextSelection.collapsed(offset: text.length),
      );
    }
    query = text;
    activeIndex = -1;
    parsed = parseQuery(
      text,
      filterFields: index.options.filterFields,
      limit: limit,
    );
    if (active) {
      hits = index.query(parsed).map((hit) => SessionHit<T>(hit)).toList();
    } else if (browseMode) {
      _applyBrowseHits();
    } else {
      hits = [];
    }
    if (location != null || rememberKey != null || _shouldSyncHash) {
      _mirror = Timer(const Duration(milliseconds: 200), _persist);
    }
    final words = wordsOf(parsed);
    final hasAugment = augment != null || augmentWithSignal != null;
    if (hasAugment &&
        (augmentWhen?.call(parsed) ??
            (words.length >= 2 || parsed.phrases.isNotEmpty))) {
      final signal = _augmentCancel = Cancellation();
      _timer = Timer(augmentDelay, () async {
        final List<T>? extra;
        try {
          extra = augmentWithSignal != null
              ? await augmentWithSignal!(parsed, signal)
              : await augment!(parsed);
        } catch (_) {
          return;
        }
        if (epoch != _epoch ||
            signal.isCancelled ||
            extra == null ||
            extra.isEmpty) {
          return;
        }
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
          if (!seen.add(id) || (complete && own.containsKey(id))) continue;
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
    _prefetchTimer?.cancel();
    if (ranked && prefetch != null && hits.isNotEmpty) {
      void warmTop() {
        for (final result in hits.take(5)) {
          prefetch!(result.hit.doc);
        }
      }

      if (prefetchDelay <= Duration.zero) {
        warmTop();
      } else {
        _prefetchTimer = Timer(prefetchDelay, warmTop);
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
    focus();
  }

  void clear() => setQuery('');

  void activate(int i) {
    activeIndex = i >= 0 && i < hits.length ? i : -1;
    notifyListeners();
  }

  void openDoc(T doc) {
    commit();
    onOpen(doc);
  }

  void open(int i) {
    if (i >= 0 && i < hits.length) openDoc(hits[i].hit.doc);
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
      case LogicalKeyboardKey.home:
        activate(0);
      case LogicalKeyboardKey.end:
        activate(hits.length - 1);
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
    _augmentCancel?.abort();
    _timer?.cancel();
    _mirror?.cancel();
    _prefetchTimer?.cancel();
    _stopHash?.call();
    location?.removeListener(_locationChanged);
    focusNode.dispose();
    input.dispose();
    super.dispose();
  }
}
