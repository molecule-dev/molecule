import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../live_preview.dart';
import '../preferences.dart';
import '../voice.dart';
import 'chat_utilities.dart';
import 'panels.dart';

// ---------------------------------------------------------------------------
// ChatDictationController (chat-dictation-controller.ts)
// ---------------------------------------------------------------------------

const String webSpeechDeadStorageKey = 'mol_chat_web_speech_dead';
const String micEngineStorageKey = 'mol_chat_mic_engine';

class ChatDictationController extends ChangeNotifier {
  ChatDictationController({
    VoiceProvider? provider,
    this.engines,
    PreferenceStore? preferences,
    this.language = 'en-US',
    this.onFinalTranscript,
  }) : _provider = provider,
       _preferences = preferences {
    _selectedEngineId =
        _preferences?.get<String>(micEngineStorageKey) ?? engines?.selectedId;
    _webSpeechDead = _preferences?.get<bool>(webSpeechDeadStorageKey) ?? false;
    _provider?.addListener(_onProviderChanged);
  }

  VoiceProvider? _provider;
  final VoiceEngines? engines;
  final PreferenceStore? _preferences;
  final String language;
  final ValueChanged<String>? onFinalTranscript;

  String _interim = '';
  VoiceFailure? _lastError;
  String? _selectedEngineId;
  bool _webSpeechDead = false;
  bool _disposed = false;

  VoiceProvider? get provider => _provider;
  VoiceState get state => _provider?.state ?? VoiceState.idle;
  bool get isSupported => _provider?.isRecognitionSupported ?? false;
  bool get isListening => state == VoiceState.listening;
  String get interimTranscript => _interim;
  VoiceFailure? get lastError => _lastError;
  String? get selectedEngineId => _selectedEngineId;
  bool get webSpeechDead => _webSpeechDead;

  void _onProviderChanged() {
    if (!_disposed) notifyListeners();
  }

  void setProvider(VoiceProvider? next) {
    if (identical(_provider, next)) return;
    _provider?.removeListener(_onProviderChanged);
    _provider = next;
    _provider?.addListener(_onProviderChanged);
    if (!_disposed) notifyListeners();
  }

  void selectEngine(String engineId) {
    _selectedEngineId = engineId;
    _preferences?.set(micEngineStorageKey, engineId);
    final selected = engines?.select(engineId);
    if (selected != null) {
      setProvider(selected.create());
    } else if (!_disposed) {
      notifyListeners();
    }
  }

  void markWebSpeechDead(bool dead) {
    _webSpeechDead = dead;
    _preferences?.set(webSpeechDeadStorageKey, dead);
    if (!_disposed) notifyListeners();
  }

  void start() {
    final p = _provider;
    if (p == null || !p.isRecognitionSupported) {
      _lastError = (
        code: 'not-supported',
        message: 'Speech recognition unavailable',
      );
      if (!_disposed) notifyListeners();
      return;
    }
    _interim = '';
    _lastError = null;
    p.startListening(
      options: RecognitionOptions(
        language: language,
        continuous: true,
        interimResults: true,
      ),
      onTranscript: (transcript) {
        if (_disposed) return;
        if (transcript.isFinal) {
          _interim = '';
          final text = transcript.transcript.trim();
          if (text.isNotEmpty) onFinalTranscript?.call(text);
        } else {
          _interim = transcript.transcript;
        }
        notifyListeners();
      },
      onError: (failure) {
        if (_disposed) return;
        _lastError = failure;
        if (failure.code == 'network' ||
            failure.code == 'service-not-allowed') {
          markWebSpeechDead(true);
        }
        notifyListeners();
      },
    );
    if (!_disposed) notifyListeners();
  }

  void stop() {
    _interim = '';
    _provider?.stopListening();
    if (!_disposed) notifyListeners();
  }

  void toggle() => isListening ? stop() : start();

  @override
  void dispose() {
    _disposed = true;
    _provider?.removeListener(_onProviderChanged);
    _provider?.stopListening();
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// ChatTestsController (chat-tests-controller.ts)
// ---------------------------------------------------------------------------

const int completedOwnTestRunIdLimit = 32;

List<String> rememberCompletedOwnTestRunId(
  List<String> existing,
  String runId,
) {
  final next = [
    for (final id in existing)
      if (id != runId) id,
    runId,
  ];
  return next.length > completedOwnTestRunIdLimit
      ? next.sublist(next.length - completedOwnTestRunIdLimit)
      : next;
}

class TestRunHandle {
  const TestRunHandle({required this.cancel, this.skipCurrent});
  final VoidCallback cancel;
  final Future<bool> Function()? skipCurrent;
}

typedef TestListLoader = Future<List<TestItem>> Function();
typedef TestRunner = TestRunHandle Function(
  List<String> testIds,
  ValueChanged<TestRunEvent> onEvent,
);

class ChatTestsController extends ChangeNotifier {
  ChatTestsController({
    this.listTests,
    this.runTestsFn,
    this.canRunTests = true,
    this.testsAvailable = true,
  });

  final TestListLoader? listTests;
  final TestRunner? runTestsFn;
  bool canRunTests;
  bool testsAvailable;

  List<TestItem> _tests = const [];
  bool _discovering = false;
  String? _discoveryError;
  TestsRunState _run = emptyTestsRunState;
  List<String> _completedOwnRunIds = const [];
  TestRunHandle? _handle;
  bool _disposed = false;

  List<TestItem> get tests => _tests;
  bool get discovering => _discovering;
  String? get discoveryError => _discoveryError;
  TestsRunState get run => _run;
  List<String> get completedOwnRunIds => List.unmodifiable(_completedOwnRunIds);
  TestsBarSummary get summary => summariseTestsBar(_run, _tests);

  Future<void> refresh() async {
    final loader = listTests;
    if (loader == null) return;
    _discovering = true;
    _discoveryError = null;
    if (!_disposed) notifyListeners();
    try {
      final found = await loader();
      if (_disposed) return;
      _tests = List.unmodifiable(found);
      _discovering = false;
      notifyListeners();
    } catch (err) {
      if (_disposed) return;
      _discovering = false;
      _discoveryError = err.toString();
      notifyListeners();
    }
  }

  void runSelected(List<String> ids) {
    final runner = runTestsFn;
    if (runner == null || !canRunTests || !testsAvailable || ids.isEmpty) {
      return;
    }
    _handle?.cancel();
    _handle = null;
    final handle = runner(ids, _onRunEvent);
    if (_run.running) _handle = handle;
  }

  void runAll() => runSelected([for (final item in _tests) item.id]);

  void _onRunEvent(TestRunEvent event) {
    if (_disposed) return;
    _run = applyTestRunEvent(_run, event);
    if (event is TestRunDoneEvent) {
      if (!_run.external && _run.runId != null) {
        _completedOwnRunIds = rememberCompletedOwnTestRunId(
          _completedOwnRunIds,
          _run.runId!,
        );
      }
      _handle = null;
    }
    notifyListeners();
  }

  /// Feeds an external run event (e.g., from the agent or another tab).
  void receiveExternalEvent(TestRunEvent event) {
    if (event is TestRunStartEvent &&
        _completedOwnRunIds.contains(event.runId)) {
      return;
    }
    _onRunEvent(event);
  }

  void cancel() {
    _handle?.cancel();
    _handle = null;
  }

  Future<void> skipCurrent() async {
    if (!canSkipTestRun(_run)) return;
    final skip = _handle?.skipCurrent;
    if (skip == null) {
      _run = markTestSkipUnavailable(_run);
      if (!_disposed) notifyListeners();
      return;
    }
    _run = requestTestSkip(_run);
    if (!_disposed) notifyListeners();
    final ok = await skip();
    if (!_disposed && !ok) {
      _run = markTestSkipUnavailable(_run);
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _handle?.cancel();
    _handle = null;
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// PreviewPanelSession (preview-panel-logic.ts + preview-panel-session.ts)
// ---------------------------------------------------------------------------

const int maxRecoveryCycles = 2;

bool isRawDocumentUrl(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null) return false;
  final path = uri.path.toLowerCase();
  return path.endsWith('.json') ||
      path.endsWith('.txt') ||
      path.endsWith('.xml') ||
      path.endsWith('.pdf') ||
      path.endsWith('.svg');
}

String? previewTargetOrigin(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null || !uri.hasScheme || uri.host.isEmpty) return null;
  return uri.origin;
}

class PreviewRuntimeError {
  const PreviewRuntimeError({
    required this.message,
    this.source,
    this.line,
    this.column,
  });

  final String message;
  final String? source;
  final int? line;
  final int? column;
}

class PreviewPanelSession extends ChangeNotifier {
  PreviewPanelSession(
    PreviewProvider preview, {
    PreviewOrientation orientation = PreviewOrientation.portrait,
    this.onPreviewErrors,
  }) : _preview = preview,
       _orientation = orientation {
    _stop = _preview.subscribe(_onPreviewChanged);
  }

  PreviewProvider _preview;
  PreviewOrientation _orientation;
  final ValueChanged<List<PreviewRuntimeError>>? onPreviewErrors;

  late VoidCallback _stop;
  int _recoveryCycles = 0;
  bool _blankDetected = false;
  final List<PreviewRuntimeError> _errors = [];
  bool _disposed = false;

  PreviewProvider get preview => _preview;
  PreviewState get state => _preview.state;
  PreviewOrientation get orientation => _orientation;
  int get recoveryCycles => _recoveryCycles;
  bool get blankDetected => _blankDetected;
  bool get canRecover => _recoveryCycles < maxRecoveryCycles;
  List<PreviewRuntimeError> get runtimeErrors => List.unmodifiable(_errors);
  ({double? width, double? height}) get resolvedSize =>
      resolveDeviceSize(state.device, _orientation);

  void _onPreviewChanged(PreviewState _) {
    if (!_disposed) notifyListeners();
  }

  void setPreview(PreviewProvider next) {
    if (identical(_preview, next)) return;
    _stop();
    _preview = next;
    _stop = _preview.subscribe(_onPreviewChanged);
    if (!_disposed) notifyListeners();
  }

  void setDevice(DeviceFrame device) {
    _preview.setDevice(device);
    if (!isDeviceRotatable(device)) {
      _orientation = PreviewOrientation.portrait;
    }
    if (!_disposed) notifyListeners();
  }

  void toggleOrientation() {
    if (!isDeviceRotatable(state.device)) return;
    _orientation = _orientation == PreviewOrientation.portrait
        ? PreviewOrientation.landscape
        : PreviewOrientation.portrait;
    if (!_disposed) notifyListeners();
  }

  void recordRuntimeError(PreviewRuntimeError error) {
    _errors.add(error);
    onPreviewErrors?.call(runtimeErrors);
    if (!_disposed) notifyListeners();
  }

  void clearRuntimeErrors() {
    if (_errors.isEmpty) return;
    _errors.clear();
    if (!_disposed) notifyListeners();
  }

  /// Reports a blank/crashed preview surface and triggers bounded recovery
  /// refreshes up to [maxRecoveryCycles]. Returns `true` if recovery refreshed.
  bool reportBlankOrCrash() {
    _blankDetected = true;
    if (_recoveryCycles < maxRecoveryCycles) {
      _recoveryCycles++;
      _preview.refresh();
      if (!_disposed) notifyListeners();
      return true;
    }
    if (!_disposed) notifyListeners();
    return false;
  }

  void markHealthy() {
    _blankDetected = false;
    _recoveryCycles = 0;
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// 6 Reactive IDE Controllers / Hooks
// ---------------------------------------------------------------------------

/// 1. Persisted chat timestamps visibility (`useChatTimestampsVisible`, default false).
class ChatTimestampsController extends ChangeNotifier {
  ChatTimestampsController({PreferenceStore? store})
    : _store = store ?? getPreferenceStore() {
    final raw = _store.get<Object>(chatTimestampsStorageKey);
    _visible = raw is bool ? raw : parseChatTimestampsVisible(raw?.toString());
    _stop = _store.subscribe(chatTimestampsStorageKey, (value) {
      final next = value is bool
          ? value
          : parseChatTimestampsVisible(value?.toString());
      if (next != _visible) {
        _visible = next;
        if (!_disposed) notifyListeners();
      }
    });
  }

  final PreferenceStore _store;
  late final VoidCallback _stop;
  bool _visible = false;
  bool _disposed = false;

  bool get visible => _visible;

  void setVisible(bool next) {
    if (_visible == next) return;
    _visible = next;
    _store.set(chatTimestampsStorageKey, next ? 'true' : 'false');
    if (!_disposed) notifyListeners();
  }

  void toggle() => setVisible(!_visible);

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}

/// 2. Persisted tests status bar visibility (`useTestsBarVisible`, default true).
class TestsBarVisibilityController extends ChangeNotifier {
  TestsBarVisibilityController({PreferenceStore? store})
    : _store = store ?? getPreferenceStore() {
    final raw = _store.get<Object>(testsBarStorageKey);
    _visible = raw is bool ? raw : parseTestsBarVisible(raw?.toString());
    _stop = _store.subscribe(testsBarStorageKey, (value) {
      final next = value is bool
          ? value
          : parseTestsBarVisible(value?.toString());
      if (next != _visible) {
        _visible = next;
        if (!_disposed) notifyListeners();
      }
    });
  }

  final PreferenceStore _store;
  late final VoidCallback _stop;
  bool _visible = true;
  bool _disposed = false;

  bool get visible => _visible;

  void setVisible(bool next) {
    if (_visible == next) return;
    _visible = next;
    _store.set(testsBarStorageKey, next ? 'true' : 'false');
    if (!_disposed) notifyListeners();
  }

  void toggle() => setVisible(!_visible);

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}

/// 3. Global IDE keyboard shortcuts dispatcher (`useKeyboardShortcuts`).
class IdeKeyboardShortcutsController extends ChangeNotifier {
  IdeKeyboardShortcutsController([List<IdeKeyboardShortcut> initial = const []])
    : _shortcuts = List.of(initial);

  final List<IdeKeyboardShortcut> _shortcuts;
  bool _enabled = true;

  List<IdeKeyboardShortcut> get shortcuts => List.unmodifiable(_shortcuts);
  bool get enabled => _enabled;

  void setShortcuts(List<IdeKeyboardShortcut> next) {
    _shortcuts
      ..clear()
      ..addAll(next);
    notifyListeners();
  }

  void setEnabled(bool value) {
    if (_enabled == value) return;
    _enabled = value;
    notifyListeners();
  }

  bool handleCombo(
    String combo, {
    bool inputFocused = false,
    bool editorFocused = false,
  }) {
    if (!_enabled) return false;
    final match = findKeyboardShortcut(
      _shortcuts,
      combo,
      inputFocused: inputFocused,
      editorFocused: editorFocused,
    );
    if (match == null) return false;
    match.handler();
    return true;
  }

  bool handleKeyEvent(
    KeyEvent event, {
    bool? isMac,
    bool inputFocused = false,
    bool editorFocused = false,
  }) {
    if (!_enabled || event is KeyUpEvent) return false;
    final kb = HardwareKeyboard.instance;
    final combo = serializeKeyEvent(
      event,
      isMac: isMac,
      metaPressed: kb.isMetaPressed,
      ctrlPressed: kb.isControlPressed,
      altPressed: kb.isAltPressed,
      shiftPressed: kb.isShiftPressed,
    );
    return handleCombo(
      combo,
      inputFocused: inputFocused,
      editorFocused: editorFocused,
    );
  }
}

/// 4. Viewport & pointer controller (`useViewport`).
class IdeViewportController extends ChangeNotifier {
  IdeViewportController({double width = 1280, bool coarsePointer = false})
    : _width = width,
      _coarsePointer = coarsePointer;

  double _width;
  bool _coarsePointer;

  double get width => _width;
  bool get isNarrow => isNarrowViewport(_width);
  bool get isCoarsePointer => _coarsePointer;

  void update({double? width, bool? coarsePointer}) {
    final nextWidth = width ?? _width;
    final nextCoarse = coarsePointer ?? _coarsePointer;
    if (nextWidth == _width && nextCoarse == _coarsePointer) return;
    _width = nextWidth;
    _coarsePointer = nextCoarse;
    notifyListeners();
  }
}

/// 5. Auto-commit countdown controller with turn-hold & periodic tick.
class AutoCommitController extends ChangeNotifier {
  AutoCommitController({
    int initialSeconds = defaultAutoCommitSeconds,
    required this.onCommitDue,
    this.tickInterval = const Duration(seconds: 1),
  }) : _state = autoCommitReducer(
         autoCommitDisabled,
         AutoCommitHydrate(initialSeconds),
       );

  final VoidCallback onCommitDue;
  final Duration tickInterval;

  AutoCommitState _state;
  bool _holding = false;
  Timer? _timer;
  bool _disposed = false;

  AutoCommitState get state => _state;
  bool get holding => _holding;

  void dispatch(AutoCommitAction action) {
    final next = autoCommitReducer(_state, action);
    if (next == _state) return;
    _state = next;
    _syncTimer();
    if (!_disposed) notifyListeners();
    _maybeFire();
  }

  void setHolding(bool hold) {
    if (_holding == hold) return;
    _holding = hold;
    _syncTimer();
    if (!_disposed) notifyListeners();
    _maybeFire();
  }

  void _syncTimer() {
    if (_disposed ||
        _holding ||
        !isAutoCommitArmed(_state) ||
        isAutoCommitDue(_state)) {
      _timer?.cancel();
      _timer = null;
      return;
    }
    _timer ??= Timer.periodic(tickInterval, (_) {
      if (_disposed || _holding) return;
      dispatch(const AutoCommitTick());
    });
  }

  void _maybeFire() {
    if (!_disposed && !_holding && isAutoCommitDue(_state)) {
      onCommitDue();
      dispatch(const AutoCommitFired());
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    super.dispose();
  }
}

/// 6. Active panel overlay controller (`/skills`, `/scripts`, `/settings`, `/test`).
class IdePanelOverlayController extends ChangeNotifier {
  String? _activeOverlay;
  String _filterQuery = '';

  String? get activeOverlay => _activeOverlay;
  String get filterQuery => _filterQuery;
  bool get isOpen => _activeOverlay != null;

  void open(String overlay, {String query = ''}) {
    _activeOverlay = overlay;
    _filterQuery = query;
    notifyListeners();
  }

  void setFilterQuery(String query) {
    if (_filterQuery == query) return;
    _filterQuery = query;
    notifyListeners();
  }

  void toggle(String overlay, {String query = ''}) {
    if (_activeOverlay == overlay) {
      close();
    } else {
      open(overlay, query: query);
    }
  }

  void close() {
    if (_activeOverlay == null) return;
    _activeOverlay = null;
    _filterQuery = '';
    notifyListeners();
  }
}
