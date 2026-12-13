import 'dart:async';
import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

import 'ai.dart';
import 'chat.dart';
import 'chat_history.dart';
import 'forms.dart';
import 'list_route.dart';
import 'live_preview.dart';
import 'models.dart';
import 'optimistic.dart';
import 'preferences.dart';
import 'push.dart';
import 'query.dart';
import 'routes.dart';
import 'state.dart';
import 'storage.dart';
import 'telemetry.dart';
import 'theme_controller.dart';
import 'version.dart';
import 'workspace.dart';

// ---------------------------------------------------------------------------
// Neutral agent identity constants (Area: chat)
// ---------------------------------------------------------------------------

const String bindingDefaultAgentName = 'the assistant';
const String bindingDefaultProductName = 'the IDE';
const ({String agentName, String productName}) bindingDefaultAgentIdentity = (
  agentName: bindingDefaultAgentName,
  productName: bindingDefaultProductName,
);

// ---------------------------------------------------------------------------
// Editor provider interface & in-memory implementation (Area: ide)
// ---------------------------------------------------------------------------

class EditorTab {
  const EditorTab({
    required this.path,
    this.content = '',
    this.language,
    this.isDirty = false,
    this.isPreview = false,
  });

  final String path;
  final String content;
  final String? language;
  final bool isDirty;
  final bool isPreview;

  EditorTab copyWith({
    String? content,
    String? language,
    bool? isDirty,
    bool? isPreview,
  }) => EditorTab(
    path: path,
    content: content ?? this.content,
    language: language ?? this.language,
    isDirty: isDirty ?? this.isDirty,
    isPreview: isPreview ?? this.isPreview,
  );
}

class EditorDiffTab {
  const EditorDiffTab({
    required this.path,
    required this.original,
    required this.modified,
    this.language,
  });

  final String path;
  final String original;
  final String modified;
  final String? language;
}

class EditorFixRequest {
  const EditorFixRequest({
    required this.path,
    required this.message,
    this.line,
    this.column,
  });

  final String path;
  final String message;
  final int? line;
  final int? column;
}

abstract interface class EditorProvider implements Listenable {
  List<EditorTab> get tabs;
  EditorTab? get activeTab;
  EditorDiffTab? get diffTab;
  void openFile(
    String path, {
    String content = '',
    String? language,
    bool preview = false,
  });
  void closeFile(String path);
  String? getContent([String? path]);
  void setContent(String content, {String? path});
  void setActiveTab(String path);
  void openDiff(EditorDiffTab diff);
  void closeDiff();
  void pinTab(String path);
  void mount(Object host);
  void focus();
  void addExtraLib(String content, String filePath);
  VoidCallback onFixWithAI(ValueChanged<EditorFixRequest> callback);
  VoidCallback subscribe(VoidCallback listener);
  void dispose();
}

const editorBond = Bond<EditorProvider>('editor');

class InMemoryEditorProvider extends ChangeNotifier implements EditorProvider {
  final List<EditorTab> _tabs = [];
  String? _activePath;
  EditorDiffTab? _diffTab;
  final List<({String content, String path})> extraLibs = [];
  final Set<ValueChanged<EditorFixRequest>> _fixListeners = {};
  bool mounted = false;
  int focusCount = 0;

  @override
  List<EditorTab> get tabs => List.unmodifiable(_tabs);

  @override
  EditorTab? get activeTab {
    final active = _activePath;
    if (active == null) return null;
    for (final tab in _tabs) {
      if (tab.path == active) return tab;
    }
    return null;
  }

  @override
  EditorDiffTab? get diffTab => _diffTab;

  @override
  void openFile(
    String path, {
    String content = '',
    String? language,
    bool preview = false,
  }) {
    final existing = _tabs.indexWhere((t) => t.path == path);
    if (existing >= 0) {
      _activePath = path;
      if (!preview && _tabs[existing].isPreview) {
        _tabs[existing] = _tabs[existing].copyWith(isPreview: false);
      }
      notifyListeners();
      return;
    }
    if (preview) {
      final prevIdx = _tabs.indexWhere((t) => t.isPreview);
      if (prevIdx >= 0) _tabs.removeAt(prevIdx);
    }
    _tabs.add(
      EditorTab(
        path: path,
        content: content,
        language: language,
        isPreview: preview,
      ),
    );
    _activePath = path;
    notifyListeners();
  }

  @override
  void closeFile(String path) {
    final index = _tabs.indexWhere((t) => t.path == path);
    if (index < 0) return;
    _tabs.removeAt(index);
    if (_activePath == path) {
      _activePath = _tabs.isEmpty
          ? null
          : _tabs[index >= _tabs.length ? _tabs.length - 1 : index].path;
    }
    notifyListeners();
  }

  @override
  String? getContent([String? path]) {
    final target = path ?? _activePath;
    if (target == null) return null;
    for (final tab in _tabs) {
      if (tab.path == target) return tab.content;
    }
    return null;
  }

  @override
  void setContent(String content, {String? path}) {
    final target = path ?? _activePath;
    if (target == null) return;
    final index = _tabs.indexWhere((t) => t.path == target);
    if (index < 0) return;
    _tabs[index] = _tabs[index].copyWith(content: content, isDirty: true);
    notifyListeners();
  }

  @override
  void setActiveTab(String path) {
    _activePath = _tabs.any((t) => t.path == path) ? path : null;
    notifyListeners();
  }

  @override
  void openDiff(EditorDiffTab diff) {
    _diffTab = diff;
    notifyListeners();
  }

  @override
  void closeDiff() {
    if (_diffTab == null) return;
    _diffTab = null;
    notifyListeners();
  }

  @override
  void pinTab(String path) {
    final index = _tabs.indexWhere((t) => t.path == path);
    if (index < 0 || !_tabs[index].isPreview) return;
    _tabs[index] = _tabs[index].copyWith(isPreview: false);
    notifyListeners();
  }

  @override
  void mount(Object host) {
    mounted = true;
  }

  @override
  void focus() {
    focusCount++;
  }

  @override
  void addExtraLib(String content, String filePath) {
    extraLibs.add((content: content, path: filePath));
  }

  void requestFixWithAI(EditorFixRequest request) {
    for (final listener in _fixListeners.toList()) {
      listener(request);
    }
  }

  @override
  VoidCallback onFixWithAI(ValueChanged<EditorFixRequest> callback) {
    _fixListeners.add(callback);
    return () => _fixListeners.remove(callback);
  }

  @override
  VoidCallback subscribe(VoidCallback listener) {
    addListener(listener);
    return () => removeListener(listener);
  }
}

// ---------------------------------------------------------------------------
// Native device & platform info snapshots (Area: native)
// ---------------------------------------------------------------------------

class DeviceInfoSnapshot {
  const DeviceInfoSnapshot({
    this.type = 'desktop',
    this.os = 'unknown',
    this.browser = 'unknown',
    this.hasTouch = false,
    this.isOnline = true,
    this.isStandalone = false,
    this.language = 'en',
    this.languages = const ['en'],
    this.features = const {},
  });

  final String type;
  final String os;
  final String browser;
  final bool hasTouch;
  final bool isOnline;
  final bool isStandalone;
  final String language;
  final List<String> languages;
  final Map<String, bool> features;

  bool supports(String feature) => features[feature] == true;
}

class PlatformInfoSnapshot {
  const PlatformInfoSnapshot({
    this.platform = 'web',
    this.isNative = false,
    this.isMobile = false,
    this.isDesktop = false,
    this.isWeb = true,
    this.isCapacitor = false,
    this.isElectron = false,
    this.isReactNative = false,
    this.isDevelopment = false,
    this.isProduction = true,
    this.appVersion,
  });

  final String platform;
  final bool isNative;
  final bool isMobile;
  final bool isDesktop;
  final bool isWeb;
  final bool isCapacitor;
  final bool isElectron;
  final bool isReactNative;
  final bool isDevelopment;
  final bool isProduction;
  final String? appVersion;

  bool isPlatform(String target) =>
      platform.toLowerCase() == target.toLowerCase();

  bool isPlatformAny(Iterable<String> targets) => targets.any(isPlatform);

  factory PlatformInfoSnapshot.detect({
    String? userAgent,
    bool isCapacitor = false,
    bool isElectron = false,
    bool isReactNative = false,
    String? capacitorPlatform,
    String? electronPlatform,
    bool isDevelopment = false,
    bool isProduction = false,
    String? appVersion,
  }) {
    if (isCapacitor) {
      final p = (capacitorPlatform ?? 'ios').toLowerCase();
      final mobile = p == 'ios' || p == 'android';
      return PlatformInfoSnapshot(
        platform: p,
        isNative: true,
        isMobile: mobile,
        isDesktop: !mobile,
        isWeb: false,
        isCapacitor: true,
        isDevelopment: isDevelopment,
        isProduction: isProduction,
        appVersion: appVersion,
      );
    }
    if (isElectron) {
      final p = (electronPlatform ?? 'linux').toLowerCase();
      return PlatformInfoSnapshot(
        platform: p,
        isNative: true,
        isMobile: false,
        isDesktop: true,
        isWeb: false,
        isElectron: true,
        isDevelopment: isDevelopment,
        isProduction: isProduction,
        appVersion: appVersion,
      );
    }
    if (isReactNative) {
      final ua = (userAgent ?? '').toLowerCase();
      final p = ua.contains('iphone') || ua.contains('ipad')
          ? 'ios'
          : 'android';
      return PlatformInfoSnapshot(
        platform: p,
        isNative: true,
        isMobile: true,
        isDesktop: false,
        isWeb: false,
        isReactNative: true,
        isDevelopment: isDevelopment,
        isProduction: isProduction,
        appVersion: appVersion,
      );
    }
    return PlatformInfoSnapshot(
      platform: 'web',
      isNative: false,
      isMobile: false,
      isDesktop: false,
      isWeb: true,
      isDevelopment: isDevelopment,
      isProduction: isProduction,
      appVersion: appVersion,
    );
  }
}

// ---------------------------------------------------------------------------
// Areas 1, 2, 3: MoleculeScope, MoleculeProvider, SessionReady, RoutedView
// ---------------------------------------------------------------------------

typedef RoutedViewBuilder = Widget Function(
  BuildContext context,
  RouteLocation? location,
);

class MoleculeServices {
  const MoleculeServices({
    this.state,
    this.auth,
    this.theme,
    this.i18n,
    this.router,
    this.http,
    this.storage,
    this.preferences,
    this.logger,
    this.chat,
    this.workspace,
    this.editor,
    this.preview,
    this.push,
    this.version,
    this.query,
    this.forms,
    this.device,
    this.platform,
    this.routedViewBuilder,
  });

  final StateProvider? state;
  final SessionProvider<Object>? auth;
  final ThemeController? theme;
  final Translations? i18n;
  final NavigationHistory? router;
  final HttpProvider? http;
  final StorageProvider? storage;
  final PreferenceStore? preferences;
  final LoggerProvider? logger;
  final ChatProvider? chat;
  final WorkspaceProvider? workspace;
  final EditorProvider? editor;
  final PreviewProvider? preview;
  final PushProvider? push;
  final VersionProvider? version;
  final QueryProvider? query;
  final FormsProvider? forms;
  final DeviceInfoSnapshot? device;
  final PlatformInfoSnapshot? platform;
  final RoutedViewBuilder? routedViewBuilder;
}

class MoleculeScope extends InheritedWidget {
  const MoleculeScope({
    super.key,
    required this.services,
    required super.child,
  });

  final MoleculeServices services;

  static MoleculeServices? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<MoleculeScope>()?.services;

  static MoleculeServices of(BuildContext context) {
    final services = maybeOf(context);
    if (services == null) {
      throw StateError(
        'MoleculeScope must be mounted above widgets calling Molecule bindings',
      );
    }
    return services;
  }

  static StateProvider requireState(BuildContext context) =>
      maybeOf(context)?.state ??
      (throw StateError(
        'useStateProvider must be used within a StateProvider',
      ));

  static SessionProvider<Object> requireAuth(BuildContext context) =>
      maybeOf(context)?.auth ??
      (throw StateError('useAuthClient must be used within an AuthProvider'));

  static ThemeController requireTheme(BuildContext context) =>
      maybeOf(context)?.theme ??
      (throw StateError(
        'useThemeProvider must be used within a ThemeProvider',
      ));

  static Translations requireI18n(BuildContext context) =>
      maybeOf(context)?.i18n ??
      (throw StateError('useI18nProvider must be used within an I18nProvider'));

  static NavigationHistory requireRouter(BuildContext context) =>
      maybeOf(context)?.router ??
      (throw StateError(
        'useRouterInstance must be used within a RouterProvider',
      ));

  static HttpProvider requireHttp(BuildContext context) =>
      maybeOf(context)?.http ??
      (throw StateError('useHttpClient must be used within an HttpProvider'));

  static StorageProvider requireStorage(BuildContext context) =>
      maybeOf(context)?.storage ??
      (throw StateError(
        'useStorageProvider must be used within a StorageProvider',
      ));

  static LoggerProvider requireLogger(BuildContext context) =>
      maybeOf(context)?.logger ??
      (throw StateError(
        'useLoggerProvider must be used within a LoggerProvider',
      ));

  static ChatProvider requireChat(BuildContext context) =>
      maybeOf(context)?.chat ??
      (throw StateError('useChatProvider must be used within a ChatProvider'));

  static WorkspaceProvider requireWorkspace(BuildContext context) =>
      maybeOf(context)?.workspace ??
      (throw StateError(
        'useWorkspaceProvider must be used within a WorkspaceProvider',
      ));

  static EditorProvider requireEditor(BuildContext context) =>
      maybeOf(context)?.editor ??
      (throw StateError(
        'useEditorProvider must be used within an EditorProvider',
      ));

  static PreviewProvider requirePreview(BuildContext context) =>
      maybeOf(context)?.preview ??
      (throw StateError(
        'usePreviewProvider must be used within a PreviewProvider',
      ));

  static FormsProvider requireForms(BuildContext context) =>
      maybeOf(context)?.forms ??
      (throw StateError('useForm requires a FormsProvider'));

  @override
  bool updateShouldNotify(MoleculeScope oldWidget) =>
      !identical(services, oldWidget.services);
}

/// Composition root providing all Molecule services down the widget tree.
/// Holds children while an attached auth client's session is `loading` unless
/// [awaitSession] is `false`.
class MoleculeProvider extends StatelessWidget {
  const MoleculeProvider({
    super.key,
    required this.child,
    this.state,
    this.auth,
    this.theme,
    this.i18n,
    this.router,
    this.http,
    this.storage,
    this.preferences,
    this.logger,
    this.chat,
    this.workspace,
    this.editor,
    this.preview,
    this.push,
    this.version,
    this.query,
    this.forms,
    this.device,
    this.platform,
    this.routedViewBuilder,
    this.awaitSession = true,
    this.sessionFallback,
  });

  final Widget child;
  final StateProvider? state;
  final SessionProvider<Object>? auth;
  final ThemeController? theme;
  final Translations? i18n;
  final NavigationHistory? router;
  final HttpProvider? http;
  final StorageProvider? storage;
  final PreferenceStore? preferences;
  final LoggerProvider? logger;
  final ChatProvider? chat;
  final WorkspaceProvider? workspace;
  final EditorProvider? editor;
  final PreviewProvider? preview;
  final PushProvider? push;
  final VersionProvider? version;
  final QueryProvider? query;
  final FormsProvider? forms;
  final DeviceInfoSnapshot? device;
  final PlatformInfoSnapshot? platform;
  final RoutedViewBuilder? routedViewBuilder;
  final bool awaitSession;
  final Widget? sessionFallback;

  @override
  Widget build(BuildContext context) {
    final services = MoleculeServices(
      state: state,
      auth: auth,
      theme: theme,
      i18n: i18n,
      router: router,
      http: http,
      storage: storage,
      preferences: preferences,
      logger: logger,
      chat: chat,
      workspace: workspace,
      editor: editor,
      preview: preview,
      push: push,
      version: version,
      query: query,
      forms: forms,
      device: device,
      platform: platform,
      routedViewBuilder: routedViewBuilder,
    );
    final content = auth != null && awaitSession
        ? SessionReady(auth: auth, fallback: sessionFallback, child: child)
        : child;
    return MoleculeScope(services: services, child: content);
  }
}

/// Holds [child] while the auth session status is [AuthStatus.loading], showing
/// [fallback] (or nothing) until decided (`authenticated`, `unauthenticated`,
/// or `unavailable`). Once shown, [child] stays mounted across later transitions.
class SessionReady extends StatefulWidget {
  const SessionReady({
    super.key,
    required this.child,
    this.auth,
    this.fallback,
  });

  final Widget child;
  final SessionProvider<Object>? auth;
  final Widget? fallback;

  @override
  State<SessionReady> createState() => _SessionReadyState();
}

class _SessionReadyState extends State<SessionReady> {
  bool _released = false;

  @override
  Widget build(BuildContext context) {
    final client = widget.auth ?? MoleculeScope.maybeOf(context)?.auth;
    if (client == null) return widget.child;
    return ValueListenableBuilder<AuthState<Object>>(
      valueListenable: client.state,
      builder: (context, authState, _) {
        if (authState.status != AuthStatus.loading) {
          _released = true;
        }
        if (_released) return widget.child;
        return widget.fallback ?? const SizedBox.shrink();
      },
    );
  }
}

/// Renders the matched routed view supplied by [MoleculeProvider.routedViewBuilder].
class RoutedView extends StatefulWidget {
  const RoutedView({super.key});

  @override
  State<RoutedView> createState() => _RoutedViewState();
}

class _RoutedViewState extends State<RoutedView> {
  NavigationHistory? _router;
  VoidCallback? _stop;

  void _attach(NavigationHistory? next) {
    if (identical(_router, next)) return;
    _stop?.call();
    _router = next;
    _stop = next?.subscribe((_, _) {
      if (mounted) setState(() {});
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _attach(MoleculeScope.maybeOf(context)?.router);
  }

  @override
  void dispose() {
    _stop?.call();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final services = MoleculeScope.maybeOf(context);
    final builder = services?.routedViewBuilder;
    if (builder == null) {
      throw StateError(
        'RoutedView requires a routedViewBuilder on MoleculeProvider',
      );
    }
    return builder(context, services?.router?.location);
  }
}

// ---------------------------------------------------------------------------
// Area 4: Store bindings (useStore, useStateProvider, useSetStore, useStoreAction)
// ---------------------------------------------------------------------------

typedef StoreUpdater<T> = T Function(T current);

/// Functional wrapper mirroring `useSetStore(store)`.
void Function(Object? valueOrUpdater) bindSetStore<T>(Store<T> store) =>
    (Object? next) {
      if (next is StoreUpdater<T>) {
        store.update(next);
      } else {
        store.setState(next as T);
      }
    };

/// Functional wrapper mirroring `useStoreAction(store, action)`.
R Function(A arg) bindStoreAction<T, A, R>(
  Store<T> store,
  R Function(void Function(T) setState, T Function() getState, A arg) action,
) =>
    (A arg) => action(store.setState, store.getState, arg);

// ---------------------------------------------------------------------------
// Area 5: Async bindings (usePromise, useAsyncState, useOptimisticValue, useOptimisticToggle)
// ---------------------------------------------------------------------------

enum PromiseStatus { idle, pending, resolved, rejected }

class PromiseState<T> {
  const PromiseState({
    this.status = PromiseStatus.idle,
    this.value,
    this.error,
  });

  final PromiseStatus status;
  final T? value;
  final Object? error;

  bool get isIdle => status == PromiseStatus.idle;
  bool get isPending => status == PromiseStatus.pending;
  bool get isResolved => status == PromiseStatus.resolved;
  bool get isRejected => status == PromiseStatus.rejected;
}

class PromiseBinding<T> extends ChangeNotifier {
  PromiseState<T> _state = PromiseState<T>();
  int _generation = 0;
  bool _disposed = false;

  PromiseState<T> get state => _state;
  PromiseStatus get status => _state.status;
  T? get value => _state.value;
  Object? get error => _state.error;

  void _emit(PromiseState<T> next) {
    _state = next;
    if (!_disposed) notifyListeners();
  }

  Future<T> run(Future<T> Function() task) async {
    final gen = ++_generation;
    _emit(PromiseState<T>(status: PromiseStatus.pending));
    try {
      final result = await task();
      if (!_disposed && gen == _generation) {
        _emit(PromiseState<T>(status: PromiseStatus.resolved, value: result));
      }
      return result;
    } catch (err) {
      if (!_disposed && gen == _generation) {
        _emit(PromiseState<T>(status: PromiseStatus.rejected, error: err));
      }
      rethrow;
    }
  }

  void cancel([String? message]) {
    if (_state.status != PromiseStatus.pending) return;
    _generation++;
    _emit(
      PromiseState<T>(
        status: PromiseStatus.rejected,
        error: message != null ? StateError(message) : null,
      ),
    );
  }

  void reset() {
    _generation++;
    _emit(PromiseState<T>());
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

class AsyncStateBinding<T> extends ChangeNotifier {
  AsyncStateBinding(this._state);

  T _state;
  bool _disposed = false;

  T get state => _state;

  void _apply(T next) {
    if (_disposed) return;
    _state = next;
    notifyListeners();
  }

  /// Replaces state with a direct value, an updater `T Function(T)`, or a Future
  /// resolving to either. A rejecting future leaves state unchanged.
  Future<void> setState(Object? next) async {
    if (next is Future) {
      try {
        final resolved = await next;
        if (_disposed) return;
        if (resolved is T Function(T)) {
          _apply(resolved(_state));
        } else {
          _apply(resolved as T);
        }
      } catch (_) {
        return;
      }
      return;
    }
    if (next is T Function(T)) {
      _apply(next(_state));
    } else {
      _apply(next as T);
    }
  }

  /// Merges a partial `Map<String, Object?>` (direct, updater, or Future) into
  /// a map-shaped state.
  Future<void> extendState(Object? partial) async {
    Object? resolved = partial;
    if (partial is Future) {
      try {
        resolved = await partial;
      } catch (_) {
        return;
      }
    }
    if (_disposed) return;
    final patch = resolved is Map<String, Object?> Function(T)
        ? resolved(_state)
        : resolved as Map<String, Object?>;
    final current = _state as Map<String, Object?>;
    _apply({...current, ...patch} as T);
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

/// Reactive boolean optimistic toggle mirroring `useOptimisticToggle`.
/// `toggle()` takes NO arguments, flips immediately, coalesces rapid taps, and
/// rolls back on rejection.
class OptimisticToggleBinding extends ChangeNotifier {
  OptimisticToggleBinding({
    required bool initial,
    required Future<bool?> Function(bool desired) commit,
    void Function(Object error, bool confirmed)? onError,
  }) : _inner = OptimisticValue<bool>(
         initial,
         commit: (next, _, _) => commit(next),
         equals: (a, b) => a == b,
         onError: onError,
       ) {
    _inner.addListener(notifyListeners);
  }

  final OptimisticValue<bool> _inner;

  bool get value => _inner.value.value;
  bool get pending => _inner.value.pending;
  Object? get error => _inner.value.error;

  void toggle() => _inner.update((current) => !current);
  void set(bool next) => _inner.set(next);
  void sync(bool server) => _inner.sync(server);
  Future<OptimisticSnapshot<bool>> settled() => _inner.settled();

  @override
  void dispose() {
    _inner.removeListener(notifyListeners);
    _inner.dispose();
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 6: Auth bindings (useAuth, useAuthClient, useUser, useIsAuthenticated)
// ---------------------------------------------------------------------------

class AuthBinding<P extends Object> extends ChangeNotifier {
  AuthBinding(this.client, {bool autoRefresh = false})
    : _autoRefresh = autoRefresh {
    client.state.addListener(_onStateChanged);
    if (autoRefresh) _maybeProbeRefresh();
  }

  final SessionProvider<P> client;
  bool _autoRefresh;
  bool _probed = false;
  bool _disposed = false;

  AuthState<P> get authState => client.state.value;
  AuthStatus get status => authState.status;
  P? get user => authState.user;
  bool get isAuthenticated => status == AuthStatus.authenticated;
  bool get loading => authState.loading || status == AuthStatus.loading;
  String? get error => authState.error;

  void setAutoRefresh(bool enabled) {
    if (_autoRefresh == enabled) return;
    _autoRefresh = enabled;
    if (enabled) _maybeProbeRefresh();
  }

  void _maybeProbeRefresh() {
    if (_probed || !_autoRefresh) return;
    if (status != AuthStatus.unauthenticated) return;
    _probed = true;
    unawaited(client.refresh().catchError((Object _) {}));
  }

  void _onStateChanged() {
    if (!_disposed) notifyListeners();
  }

  Future<bool> login({
    required String identifier,
    required String password,
    String? twoFactorToken,
    bool? remember,
  }) => client.login(
    identifier: identifier,
    password: password,
    twoFactorToken: twoFactorToken,
    remember: remember,
  );

  Future<void> logout() => client.logout();
  Future<void> refresh() => client.refresh();
  Future<void> setUser(P? profile) => client.setUser(profile);
  Future<void> setSession(AuthSession<P> session) => client.setSession(session);
  Future<void> setAccessToken(String? token) => client.setAccessToken(token);

  @override
  void dispose() {
    _disposed = true;
    client.state.removeListener(_onStateChanged);
    super.dispose();
  }
}

class UserBinding<P extends Object> extends ChangeNotifier {
  UserBinding(this.client) {
    client.state.addListener(_onChanged);
  }

  final SessionProvider<P> client;
  P? get user => client.state.value.user;

  void _onChanged() => notifyListeners();

  @override
  void dispose() {
    client.state.removeListener(_onChanged);
    super.dispose();
  }
}

class IsAuthenticatedBinding extends ChangeNotifier {
  IsAuthenticatedBinding(this.client) {
    client.state.addListener(_onChanged);
  }

  final SessionProvider<Object> client;
  bool get isAuthenticated =>
      client.state.value.status == AuthStatus.authenticated;

  void _onChanged() => notifyListeners();

  @override
  void dispose() {
    client.state.removeListener(_onChanged);
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 7: Auth flows (useLogin, useSignup, useOAuth, usePasswordReset,
//         useChangePassword, useProfileForm, useVerifyPaymentReturn)
// ---------------------------------------------------------------------------

class LoginBinding extends ChangeNotifier {
  LoginBinding(this.client);

  final SessionProvider<Object> client;
  bool _loading = false;
  Object? _error;
  bool _succeeded = false;
  int _generation = 0;
  bool _disposed = false;

  bool get loading => _loading;
  Object? get error => _error;
  bool get succeeded => _succeeded;

  Future<bool> login({
    required String identifier,
    required String password,
    String? twoFactorToken,
    bool? remember,
  }) async {
    final gen = ++_generation;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      final ok = await client.login(
        identifier: identifier,
        password: password,
        twoFactorToken: twoFactorToken,
        remember: remember,
      );
      if (!_disposed && gen == _generation) {
        _loading = false;
        _succeeded = ok;
        notifyListeners();
      }
      return ok;
    } catch (err) {
      if (!_disposed && gen == _generation) {
        _loading = false;
        _error = err;
        notifyListeners();
      }
      rethrow;
    }
  }

  void reset() {
    _loading = false;
    _error = null;
    _succeeded = false;
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

class SignupBinding extends ChangeNotifier {
  SignupBinding(this.client);

  final AuthProvider client;
  bool _loading = false;
  Object? _error;
  bool _succeeded = false;
  int _generation = 0;
  bool _disposed = false;

  bool get loading => _loading;
  Object? get error => _error;
  bool get succeeded => _succeeded;

  Future<void> signup({
    required String username,
    required String email,
    required String password,
    String? name,
  }) async {
    final gen = ++_generation;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      await client.register(
        username: username,
        email: email,
        password: password,
        name: name,
      );
      if (!_disposed && gen == _generation) {
        _loading = false;
        _succeeded = true;
        notifyListeners();
      }
    } catch (err) {
      if (!_disposed && gen == _generation) {
        _loading = false;
        _error = err;
        notifyListeners();
      }
      rethrow;
    }
  }

  void reset() {
    _loading = false;
    _error = null;
    _succeeded = false;
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

class OAuthBinding extends ChangeNotifier {
  OAuthBinding({
    required this.client,
    List<String> providers = const [],
    this.oauthEndpoint = 'users/oauth',
    this.storage,
    this.storageKey = 'molecule:oauth:provider',
    this.onRedirect,
    this.onSuccess,
  }) : _providers = List.unmodifiable(providers);

  final SessionProvider<Object> client;
  List<String> _providers;
  final String oauthEndpoint;
  final StorageProvider? storage;
  final String storageKey;
  final ValueChanged<Uri>? onRedirect;
  final VoidCallback? onSuccess;

  bool _loading = false;
  Object? _error;
  String? _stashedProvider;
  bool _disposed = false;

  List<String> get providers => _providers;
  bool get loading => _loading;
  Object? get error => _error;
  String? get stashedProvider => _stashedProvider;

  void setProviders(List<String> next) {
    _providers = List.unmodifiable(next);
    if (!_disposed) notifyListeners();
  }

  Uri getOAuthUrl(String provider, {String redirectTo = '/'}) =>
      client.oauthUri(provider, redirectTo: redirectTo);

  Future<Uri> redirect(String provider, {String redirectTo = '/'}) async {
    _stashedProvider = provider;
    await storage?.write(storageKey, provider);
    final uri = getOAuthUrl(provider, redirectTo: redirectTo);
    onRedirect?.call(uri);
    if (!_disposed) notifyListeners();
    return uri;
  }

  Future<bool> handleCallback({
    required String code,
    String state = '',
    String? provider,
  }) async {
    final resolvedProvider =
        provider ?? _stashedProvider ?? await storage?.read(storageKey);
    if (resolvedProvider == null || resolvedProvider.isEmpty) return false;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      await client.loginOAuth(
        provider: resolvedProvider,
        code: code,
        state: state,
      );
      _stashedProvider = null;
      await storage?.remove(storageKey);
      if (!_disposed) {
        _loading = false;
        notifyListeners();
        onSuccess?.call();
      }
      return true;
    } catch (err) {
      if (!_disposed) {
        _loading = false;
        _error = err;
        notifyListeners();
      }
      return false;
    }
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

class PasswordResetBinding extends ChangeNotifier {
  PasswordResetBinding(this.client);

  final SessionProvider<Object> client;
  bool _requestLoading = false;
  Object? _requestError;
  bool _requestSent = false;
  bool _confirmLoading = false;
  Object? _confirmError;
  bool _confirmed = false;
  bool _disposed = false;

  bool get requestLoading => _requestLoading;
  Object? get requestError => _requestError;
  bool get requestSent => _requestSent;
  bool get confirmLoading => _confirmLoading;
  Object? get confirmError => _confirmError;
  bool get confirmed => _confirmed;

  Future<void> requestReset(String email) async {
    _requestLoading = true;
    _requestError = null;
    if (!_disposed) notifyListeners();
    try {
      await client.forgotPassword(email);
      if (!_disposed) {
        _requestLoading = false;
        _requestSent = true;
        notifyListeners();
      }
    } catch (err) {
      if (!_disposed) {
        _requestLoading = false;
        _requestError = err;
        notifyListeners();
      }
      rethrow;
    }
  }

  Future<void> confirmReset({
    required String token,
    required String password,
  }) async {
    _confirmLoading = true;
    _confirmError = null;
    if (!_disposed) notifyListeners();
    try {
      await client.resetPassword(token: token, password: password);
      if (!_disposed) {
        _confirmLoading = false;
        _confirmed = true;
        notifyListeners();
      }
    } catch (err) {
      if (!_disposed) {
        _confirmLoading = false;
        _confirmError = err;
        notifyListeners();
      }
      rethrow;
    }
  }

  void reset() {
    _requestLoading = false;
    _requestError = null;
    _requestSent = false;
    _confirmLoading = false;
    _confirmError = null;
    _confirmed = false;
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

class ChangePasswordBinding extends ChangeNotifier {
  ChangePasswordBinding(this.client);

  final SessionProvider<Object> client;
  bool _loading = false;
  Object? _error;
  bool _succeeded = false;
  bool _disposed = false;

  bool get loading => _loading;
  Object? get error => _error;
  bool get succeeded => _succeeded;

  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  }) async {
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      await client.changePassword(
        currentPassword: currentPassword,
        newPassword: newPassword,
      );
      if (!_disposed) {
        _loading = false;
        _succeeded = true;
        notifyListeners();
      }
    } catch (err) {
      if (!_disposed) {
        _loading = false;
        _error = err;
        notifyListeners();
      }
      rethrow;
    }
  }

  void reset() {
    _loading = false;
    _error = null;
    _succeeded = false;
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

/// Composes [SessionProvider] and [FormController] for editable account/profile forms.
class ProfileFormBinding<P extends Object> extends ChangeNotifier {
  ProfileFormBinding({
    required this.client,
    required FormValues defaultValues,
    required this.toValues,
    required this.save,
    this.toPatch,
    this.getIdentity,
    this.onSaved,
    Map<String, ValidationSchema> schema = const {},
    FormOptions options = const FormOptions(),
  }) : _defaults = Map.unmodifiable(defaultValues),
       form = FormController(defaultValues, schema, options: options) {
    form.addListener(_onFormChanged);
    client.state.addListener(_onAuthChanged);
    _syncFromAuth(initial: true);
  }

  final SessionProvider<P> client;
  final FormValues _defaults;
  final FormValues Function(P user) toValues;
  final Future<P> Function(FormValues patch) save;
  final FormValues Function(FormValues changes)? toPatch;
  final Object? Function(P user)? getIdentity;
  final FutureOr<void> Function(P saved)? onSaved;
  final FormController form;

  bool _ready = false;
  bool _submitting = false;
  Object? _error;
  int? _ownerRevision;
  Object? _ownerIdentity;
  FormValues _baseline = const {};
  Future<P?>? _inflight;
  P? _pendingSavedCallback;
  bool _disposed = false;

  bool get ready => _ready;
  bool get isSubmitting => _submitting;
  Object? get error => _error;
  FormSnapshot get snapshot => form.state;

  void _onFormChanged() {
    if (!_disposed) notifyListeners();
  }

  void _onAuthChanged() => _syncFromAuth(initial: false);

  void _syncFromAuth({required bool initial}) {
    final user = client.state.value.user;
    if (user == null) {
      final wasReady = _ready;
      _ready = false;
      _ownerRevision = null;
      _ownerIdentity = null;
      _baseline = _defaults;
      _pendingSavedCallback = null;
      if (wasReady && !initial) {
        form.reset(_defaults);
      }
      if (!_disposed) notifyListeners();
      return;
    }
    final nextRev = client.sessionRevision;
    final nextId = getIdentity?.call(user);
    final accountChanged =
        _ready &&
        (nextRev != _ownerRevision ||
            (getIdentity != null && nextId != _ownerIdentity));
    final hydrated = toValues(user);
    _ownerRevision = nextRev;
    _ownerIdentity = nextId;
    _baseline = Map.unmodifiable(hydrated);
    _ready = true;
    if (accountChanged) {
      _pendingSavedCallback = null;
      _error = null;
      form.reset(hydrated);
    } else if (initial || !_submitting) {
      form.updateValues(hydrated, keepDirtyValues: true);
    }
    if (!_disposed) notifyListeners();
  }

  FormValues _changedFields() {
    final live = form.values;
    final changes = <String, Object?>{};
    for (final entry in live.entries) {
      if (!formValuesEqual(entry.value, _baseline[entry.key])) {
        changes[entry.key] = entry.value;
      }
    }
    return changes;
  }

  Future<P?> submit() {
    if (!_ready) return Future.value(null);
    if (_inflight != null) return _inflight!;
    final future = _runSubmit();
    _inflight = future;
    future.whenComplete(() {
      if (identical(_inflight, future)) _inflight = null;
    });
    return future;
  }

  Future<P?> _runSubmit() async {
    final pendingSaved = _pendingSavedCallback;
    if (pendingSaved != null) {
      _submitting = true;
      _error = null;
      if (!_disposed) notifyListeners();
      try {
        await onSaved?.call(pendingSaved);
        _pendingSavedCallback = null;
        if (!_disposed) {
          _submitting = false;
          notifyListeners();
        }
        return pendingSaved;
      } catch (err) {
        if (!_disposed) {
          _submitting = false;
          _error = err;
          notifyListeners();
        }
        return null;
      }
    }

    final startRevision = _ownerRevision;
    final startIdentity = _ownerIdentity;
    _submitting = true;
    _error = null;
    if (!_disposed) notifyListeners();

    final valid = await form.validate();
    if (_disposed ||
        !_ready ||
        _ownerRevision != startRevision ||
        _ownerIdentity != startIdentity) {
      _submitting = false;
      return null;
    }
    if (!valid) {
      _submitting = false;
      notifyListeners();
      return null;
    }

    final changes = _changedFields();
    if (changes.isEmpty) {
      _submitting = false;
      notifyListeners();
      return null;
    }

    final submittedSnapshot = Map<String, Object?>.from(form.values);
    final patch = toPatch?.call(changes) ?? changes;
    try {
      final saved = await save(patch);
      if (_disposed) return saved;
      final savedValues = toValues(saved);
      _baseline = Map.unmodifiable(savedValues);
      // Preserve edits made while saving, but clean fields unchanged since submit.
      final current = form.values;
      final merged = <String, Object?>{};
      for (final key in {...savedValues.keys, ...current.keys}) {
        final editedDuringSave = !formValuesEqual(
          current[key],
          submittedSnapshot[key],
        );
        merged[key] = editedDuringSave ? current[key] : savedValues[key];
      }
      form.reset(savedValues);
      for (final entry in merged.entries) {
        if (!formValuesEqual(entry.value, savedValues[entry.key])) {
          form.setValue(entry.key, entry.value, shouldValidate: false);
        }
      }
      if (onSaved != null) {
        try {
          await onSaved!(saved);
        } catch (err) {
          _pendingSavedCallback = saved;
          if (!_disposed) {
            _submitting = false;
            _error = err;
            notifyListeners();
          }
          return null;
        }
      }
      if (!_disposed) {
        _submitting = false;
        notifyListeners();
      }
      return saved;
    } catch (err) {
      if (!_disposed) {
        _submitting = false;
        _error = err;
        notifyListeners();
      }
      return null;
    }
  }

  void reset() {
    _error = null;
    _pendingSavedCallback = null;
    form.reset(_ready ? _baseline : _defaults);
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    form.removeListener(_onFormChanged);
    client.state.removeListener(_onAuthChanged);
    form.dispose();
    super.dispose();
  }
}

enum PaymentVerificationStatus { idle, verifying, verified, error }

/// Confirms a post-checkout payment return URL query parameter against
/// `POST /users/:id/verify-payment/:provider`.
class VerifyPaymentReturnBinding extends ChangeNotifier {
  VerifyPaymentReturnBinding({
    required this.http,
    required this.auth,
    required this.router,
    this.fallbackProvider,
    this.enabled = true,
    this.cleanUrl = true,
    this.logger,
  }) {
    auth.state.addListener(_maybeStart);
    _maybeStart();
  }

  final HttpProvider http;
  final SessionProvider<Object> auth;
  final NavigationHistory router;
  final String? fallbackProvider;
  final bool enabled;
  final bool cleanUrl;
  final Logger? logger;

  PaymentVerificationStatus _status = PaymentVerificationStatus.idle;
  String? _provider;
  String? _transactionId;
  Object? _error;
  bool _started = false;
  bool _disposed = false;

  PaymentVerificationStatus get status => _status;
  String? get provider => _provider;
  String? get transactionId => _transactionId;
  Object? get error => _error;

  static ({String? provider, String? id}) extractParams(
    RouteLocation location, {
    String? fallbackProvider,
  }) {
    final id =
        location.param('sessionId') ??
        location.param('session_id') ??
        location.param('subscriptionId') ??
        location.param('subscription_id') ??
        location.param('token');
    final provider = location.param('provider') ?? fallbackProvider;
    return (provider: provider, id: id);
  }

  void _maybeStart() {
    if (!enabled || _started || _disposed) return;
    final extracted = extractParams(
      router.location,
      fallbackProvider: fallbackProvider,
    );
    if (extracted.id == null || extracted.id!.isEmpty) return;
    if (auth.state.value.status == AuthStatus.loading) return;
    final user = auth.state.value.user;
    if (user == null) return;
    _provider = extracted.provider;
    _transactionId = extracted.id;
    if (_provider == null || _provider!.isEmpty) return;
    _started = true;
    unawaited(_verify(user));
  }

  String _userId(Object user) {
    if (user is User) return user.id;
    if (user is Map && user['id'] != null) return user['id'].toString();
    return user.toString();
  }

  Future<void> _verify(Object user) async {
    _status = PaymentVerificationStatus.verifying;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      await http.post(
        'users/${Uri.encodeComponent(_userId(user))}/verify-payment/${Uri.encodeComponent(_provider!)}',
        {'transactionId': _transactionId},
      );
      try {
        await auth.refresh();
      } catch (_) {
        // Refresh failure after verified purchase still counts as verified.
      }
      if (cleanUrl && !_disposed) {
        final cleaned = Map<String, List<String>>.from(router.location.query)
          ..remove('sessionId')
          ..remove('session_id')
          ..remove('subscriptionId')
          ..remove('subscription_id')
          ..remove('token')
          ..remove('provider');
        await router.navigate(
          router.location.pathname +
              stringifyQuery(cleaned) +
              router.location.hash,
          replace: true,
        );
      }
      if (!_disposed) {
        _status = PaymentVerificationStatus.verified;
        notifyListeners();
      }
    } catch (err) {
      if (_disposed) {
        logger?.error(err);
      } else {
        _status = PaymentVerificationStatus.error;
        _error = err;
        notifyListeners();
      }
    }
  }

  Future<void> retry() async {
    final user = auth.state.value.user;
    if (user == null || _provider == null || _transactionId == null) return;
    await _verify(user);
  }

  @override
  void dispose() {
    _disposed = true;
    auth.state.removeListener(_maybeStart);
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 8: HTTP bindings (useHttp, useHttpClient, useGet, usePost, usePut, usePatch, useDelete)
// ---------------------------------------------------------------------------

class HttpRequestBinding<T> extends ChangeNotifier {
  HttpRequestBinding({
    required this.client,
    required this.method,
    required this.url,
    this.immediate = false,
    this.params = const {},
    this.headers = const {},
    this.data,
    this.decoder,
    this.onSuccess,
    this.onError,
  }) {
    if (immediate) {
      unawaited(execute());
    }
  }

  factory HttpRequestBinding.get(
    HttpProvider client,
    String url, {
    bool immediate = true,
    Map<String, Object?> params = const {},
    Map<String, String> headers = const {},
    T Function(Object?)? decoder,
    ValueChanged<T>? onSuccess,
    ValueChanged<Object>? onError,
  }) => HttpRequestBinding<T>(
    client: client,
    method: HttpMethod.get,
    url: url,
    immediate: immediate,
    params: params,
    headers: headers,
    decoder: decoder,
    onSuccess: onSuccess,
    onError: onError,
  );

  factory HttpRequestBinding.post(
    HttpProvider client,
    String url, {
    bool immediate = false,
    Object? data,
    Map<String, Object?> params = const {},
    Map<String, String> headers = const {},
    T Function(Object?)? decoder,
    ValueChanged<T>? onSuccess,
    ValueChanged<Object>? onError,
  }) => HttpRequestBinding<T>(
    client: client,
    method: HttpMethod.post,
    url: url,
    immediate: immediate,
    data: data,
    params: params,
    headers: headers,
    decoder: decoder,
    onSuccess: onSuccess,
    onError: onError,
  );

  factory HttpRequestBinding.put(
    HttpProvider client,
    String url, {
    bool immediate = false,
    Object? data,
    Map<String, Object?> params = const {},
    Map<String, String> headers = const {},
    T Function(Object?)? decoder,
  }) => HttpRequestBinding<T>(
    client: client,
    method: HttpMethod.put,
    url: url,
    immediate: immediate,
    data: data,
    params: params,
    headers: headers,
    decoder: decoder,
  );

  factory HttpRequestBinding.patch(
    HttpProvider client,
    String url, {
    bool immediate = false,
    Object? data,
    Map<String, Object?> params = const {},
    Map<String, String> headers = const {},
    T Function(Object?)? decoder,
  }) => HttpRequestBinding<T>(
    client: client,
    method: HttpMethod.patch,
    url: url,
    immediate: immediate,
    data: data,
    params: params,
    headers: headers,
    decoder: decoder,
  );

  factory HttpRequestBinding.delete(
    HttpProvider client,
    String url, {
    bool immediate = false,
    Object? data,
    Map<String, Object?> params = const {},
    Map<String, String> headers = const {},
    T Function(Object?)? decoder,
  }) => HttpRequestBinding<T>(
    client: client,
    method: HttpMethod.delete,
    url: url,
    immediate: immediate,
    data: data,
    params: params,
    headers: headers,
    decoder: decoder,
  );

  final HttpProvider client;
  final HttpMethod method;
  final String url;
  final bool immediate;
  final Map<String, Object?> params;
  final Map<String, String> headers;
  final Object? data;
  final T Function(Object?)? decoder;
  final ValueChanged<T>? onSuccess;
  final ValueChanged<Object>? onError;

  T? _value;
  Object? _error;
  bool _loading = false;
  int _generation = 0;
  bool _disposed = false;

  T? get value => _value;
  Object? get error => _error;
  bool get loading => _loading;

  Future<T?> execute({
    Object? overrideData,
    Map<String, Object?>? overrideParams,
    Map<String, String>? overrideHeaders,
  }) async {
    final gen = ++_generation;
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      final config = RequestConfig(
        method,
        url,
        data: overrideData ?? data,
        params: overrideParams ?? params,
        headers: overrideHeaders ?? headers,
      );
      final response = decoder != null
          ? await client.decode<T>(config, decoder!)
          : await client.json(config);
      final result = response.data as T;
      if (!_disposed && gen == _generation) {
        _value = result;
        _loading = false;
        notifyListeners();
        onSuccess?.call(result);
      }
      return result;
    } catch (err) {
      if (!_disposed && gen == _generation) {
        _error = err;
        _loading = false;
        notifyListeners();
        onError?.call(err);
      }
      return null;
    }
  }

  void reset() {
    _generation++;
    _value = null;
    _error = null;
    _loading = false;
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 9: Forms bindings (useForm, useFieldState, useWatch)
// ---------------------------------------------------------------------------

class FieldStateBinding extends ChangeNotifier {
  FieldStateBinding(this.controller, this.name) {
    controller.addListener(_onChanged);
  }

  final FormController controller;
  final String name;
  bool _disposed = false;

  FieldState get state => controller.field(name);
  Object? get value => state.value;
  String? get error => state.error;
  bool get touched => state.touched;
  bool get dirty => state.dirty;
  bool get valid => state.valid;
  bool get validating => state.validating;

  void onChange(Object? next) => controller.setValue(name, next);
  void onBlur() => controller.register(name).onBlur();
  void setError(String? message) => controller.setError(name, message);

  void _onChanged() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    controller.removeListener(_onChanged);
    super.dispose();
  }
}

class WatchBinding<T> extends ChangeNotifier {
  WatchBinding(this.controller, this.name)
    : _value = controller.getValue(name) as T? {
    controller.addListener(_onChanged);
  }

  final FormController controller;
  final String name;
  T? _value;
  bool _disposed = false;

  T? get value => _value;

  void _onChanged() {
    final next = controller.getValue(name) as T?;
    if (!formValuesEqual(next, _value)) {
      _value = next;
      if (!_disposed) notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    controller.removeListener(_onChanged);
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 10: i18n bindings (useTranslation, useT, useLocale, useDirection,
//          useI18nProvider, useRichTranslation, useI18nError)
// ---------------------------------------------------------------------------

class TranslationBinding extends ChangeNotifier {
  TranslationBinding([Translations? provider])
    : provider = provider ?? translations {
    this.provider.addListener(_onLocaleChange);
  }

  final Translations provider;
  bool _disposed = false;

  String get locale => provider.locale;
  TextDirection get direction => provider.direction;
  String get directionName => direction == TextDirection.rtl ? 'rtl' : 'ltr';

  String translate(
    String key, {
    String? defaultValue,
    Map<String, Object?> values = const {},
    int? count,
  }) => provider.translate(
    key,
    defaultValue: defaultValue,
    values: values,
    count: count,
  );

  /// Shorthand matching `useT()`: `t('key', 'Default')` or `t('key', values: ...)`.
  String call(
    String key, [
    String? defaultValue,
    Map<String, Object?> values = const {},
    int? count,
  ]) =>
      translate(key, defaultValue: defaultValue, values: values, count: count);

  Future<void> setLocale(String code) => provider.setLocale(code);

  String formatNumber(num value, {NumberStyle style = NumberStyle.decimal}) =>
      provider.formatNumber(value, style: style);

  String formatDate(DateTime value, {DateStyle style = DateStyle.medium}) =>
      provider.formatDate(value, dateStyle: style);

  List<RichNode> rich(
    String key, {
    String? defaultValue,
    Map<String, Object?> values = const {},
  }) => createRichTranslator(provider.translate)(
    key,
    values: values,
    defaultValue: defaultValue,
  );

  String? formatError(Object? error) {
    if (error == null) return null;
    if (error is I18nError) {
      return provider.translate(
        error.key,
        values: error.values,
        defaultValue: error.fallback ?? error.key,
      );
    }
    return error.toString();
  }

  void _onLocaleChange() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    provider.removeListener(_onLocaleChange);
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 11: Logger bindings (useLogger, useLoggerProvider, useRootLogger, useChildLogger)
// ---------------------------------------------------------------------------

class LoggerBinding {
  const LoggerBinding(this.provider);

  final LoggerProvider provider;

  Logger logger(
    String name, {
    LogLevel? level,
    Properties context = const {},
  }) => level != null || context.isNotEmpty
      ? provider.createLogger(name, level: level, context: context)
      : provider.getLogger(name);

  Logger rootLogger() => provider.getLogger();

  Logger childLogger(String parentName, Properties context) => context.isEmpty
      ? provider.getLogger(parentName)
      : provider.getLogger(parentName).child(parentName, context: context);
}

// ---------------------------------------------------------------------------
// Area 12: Router bindings (useRouter, useRouterInstance, useLocation,
//          useParams, useQuery, useNavigate, useIsActive, useLinkRouter,
//          useListRoute, useConsumedSearchParam)
// ---------------------------------------------------------------------------

/// Mirrors `useLinkRouter(to)`: returns `router` if present; without a router,
/// returns `null` for external URLs (`http://`, `https://`, `mailto:`, etc.)
/// and throws [StateError] for internal app paths.
NavigationHistory? resolveLinkRouter(
  NavigationHistory? router,
  String to, {
  Uri? origin,
}) {
  if (router != null) return router;
  final internal = resolveLinkPath(to, origin: origin);
  if (internal == null) return null;
  throw StateError(
    'useLinkRouter requires a RouterProvider for app path "$to"',
  );
}

class RouterBinding extends ChangeNotifier {
  RouterBinding(this.history) {
    _stop = history.subscribe((_, _) {
      if (!_disposed) notifyListeners();
    });
  }

  final NavigationHistory history;
  late final VoidCallback _stop;
  bool _disposed = false;

  RouteLocation get location => history.location;
  RouteParams get params => history.params;

  /// Flattened query map (single string for 1 value, list for repeated keys).
  Map<String, Object> get query => {
    for (final entry in history.location.query.entries)
      entry.key: entry.value.length == 1 ? entry.value.first : entry.value,
  };

  Future<bool> navigate(
    String path, {
    bool replace = false,
    Object? state,
    bool preserveQuery = false,
    bool preserveHash = false,
  }) => history.navigate(
    path,
    replace: replace,
    state: state,
    preserveQuery: preserveQuery,
    preserveHash: preserveHash,
  );

  Future<bool> navigateTo(
    String name, {
    RouteParams params = const {},
    QueryParams query = const {},
    bool replace = false,
    Object? state,
  }) => history.navigate(
    history.generatePath(name, params: params, query: query),
    replace: replace,
    state: state,
  );

  bool isActive(String path, {bool exact = false}) =>
      history.isActive(path, exact: exact);

  void back() => history.back();
  void forward() => history.forward();

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}

/// Reactive binding wrapping [ListRoute] over [NavigationHistory].
class ListRouteBinding extends ChangeNotifier {
  ListRouteBinding(
    this.history, {
    this.pageSize = 20,
    this.pageParam = 'page',
    this.path,
    this.filtersConfig = const {},
    this.selections = const {},
    this.defaultSelection,
    this.auth,
  }) {
    _route = _build();
    _stop = history.subscribe((_, _) {
      _route = _build();
      if (!_disposed) notifyListeners();
    });
  }

  final NavigationHistory history;
  final int pageSize;
  final String pageParam;
  final String? path;
  final Map<String, ListRouteFilter> filtersConfig;
  final Map<String, ListRouteSelection> selections;
  final String? defaultSelection;
  final ListAuth? auth;

  late ListRoute _route;
  late final VoidCallback _stop;
  bool _disposed = false;

  ListRoute get route => _route;

  ListRoute _build() => ListRoute(
    history,
    pageSize: pageSize,
    pageParam: pageParam,
    path: path,
    filtersConfig: filtersConfig,
    selections: selections,
    defaultSelection: defaultSelection,
    auth: auth,
  );

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}

/// Consumes a search parameter from the current URL on mount/navigation,
/// strips it with `replace`, and remembers the consumed value per history entry
/// so navigating Back restores it.
class ConsumedSearchParamBinding extends ChangeNotifier {
  ConsumedSearchParamBinding(this.history, this.paramName) {
    _stop = history.subscribe((_, _) => _consumeCurrent());
    _consumeCurrent();
  }

  final NavigationHistory history;
  final String paramName;
  late final VoidCallback _stop;
  final Map<int?, String?> _byEntry = {};
  String? _value;
  bool _disposed = false;

  String? get value => _value;

  void _consumeCurrent() {
    if (_disposed) return;
    final loc = history.location;
    final found = loc.param(paramName);
    if (found != null) {
      _byEntry[loc.key] = found;
      _value = found;
      final remaining = Map<String, List<String>>.from(loc.query)
        ..remove(paramName);
      unawaited(
        history.navigate(
          loc.pathname + stringifyQuery(remaining) + loc.hash,
          replace: true,
          state: loc.state,
        ),
      );
      notifyListeners();
      return;
    }
    if (_byEntry.containsKey(loc.key)) {
      final remembered = _byEntry[loc.key];
      if (remembered != _value) {
        _value = remembered;
        notifyListeners();
      }
    }
  }

  void setValue(String? next) {
    _value = next;
    _byEntry[history.location.key] = next;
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
// Area 13: Storage bindings (useStorage, useStorageProvider, useStorageValue,
//          useStoragePreference)
// ---------------------------------------------------------------------------

class StorageBinding {
  const StorageBinding(this.provider);

  final StorageProvider provider;

  Future<T?> get<T>(String key) async {
    final raw = await provider.read(key);
    if (raw == null) return null;
    try {
      return jsonDecode(raw) as T?;
    } on FormatException {
      return raw as T?;
    }
  }

  Future<void> set(String key, Object? value) =>
      provider.write(key, value is String ? value : jsonEncode(value));

  Future<void> remove(String key) => provider.remove(key);
  Future<void> clear() => provider.clear();
  Future<Set<String>> keys() => provider.keys();
}

class StorageValueBinding<T> extends ChangeNotifier {
  StorageValueBinding(
    this.provider,
    String key, {
    this.defaultValue,
    this.sync = false,
  }) : _key = key,
       _value = defaultValue {
    _subscribeSync();
    unawaited(_load());
  }

  final StorageProvider provider;
  String _key;
  final T? defaultValue;
  final bool sync;

  T? _value;
  bool _loading = true;
  Object? _error;
  int _generation = 0;
  VoidCallback? _stopSync;
  bool _disposed = false;

  String get key => _key;
  T? get value => _value;
  bool get loading => _loading;
  Object? get error => _error;

  T? _decode(String? raw) {
    if (raw == null) return defaultValue;
    try {
      return jsonDecode(raw) as T?;
    } on FormatException {
      return raw as T?;
    }
  }

  void _subscribeSync() {
    _stopSync?.call();
    _stopSync = null;
    if (!sync || provider is! ObservableStorage) return;
    _stopSync = (provider as ObservableStorage).subscribe(_key, (raw) {
      if (_disposed) return;
      _value = _decode(raw);
      notifyListeners();
    });
  }

  Future<void> _load() async {
    final gen = ++_generation;
    _loading = true;
    _error = null;
    try {
      final raw = await provider.read(_key);
      if (_disposed || gen != _generation) return;
      _value = _decode(raw);
      _loading = false;
      notifyListeners();
    } catch (err) {
      if (_disposed || gen != _generation) return;
      _error = err;
      _loading = false;
      notifyListeners();
    }
  }

  void setKey(String nextKey) {
    if (nextKey == _key) return;
    _key = nextKey;
    _value = defaultValue;
    _subscribeSync();
    unawaited(_load());
    if (!_disposed) notifyListeners();
  }

  Future<void> setValue(T next) async {
    _generation++; // Cancel any pending initial read so write wins.
    _value = next;
    _loading = false;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      await provider.write(_key, jsonEncode(next));
    } catch (err) {
      if (!_disposed) {
        _error = err;
        notifyListeners();
      }
      rethrow;
    }
  }

  Future<void> removeValue() async {
    _generation++;
    _value = defaultValue;
    _loading = false;
    _error = null;
    if (!_disposed) notifyListeners();
    await provider.remove(_key);
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    _stopSync?.call();
    super.dispose();
  }
}

class StoragePreferenceBinding<T> extends ChangeNotifier {
  StoragePreferenceBinding(this.store, String? key, {this.defaultValue})
    : _key = key {
    _attach();
  }

  final PreferenceStore store;
  String? _key;
  final T? defaultValue;

  T? _value;
  bool _ready = false;
  VoidCallback? _stop;
  bool _disposed = false;

  String? get key => _key;
  T? get value => _value;
  bool get ready => _ready;

  void _attach() {
    _stop?.call();
    _stop = null;
    final k = _key;
    if (k == null) {
      _value = defaultValue;
      _ready = true;
      return;
    }
    final existing = store.get<T>(k);
    _value = existing ?? defaultValue;
    final provider = store.resolve();
    _ready = provider == null || provider is SynchronousStorage;
    _stop = store.subscribe(k, (next) {
      if (_disposed) return;
      _value = (next as T?) ?? defaultValue;
      _ready = true;
      notifyListeners();
    });
    if (!_ready) {
      unawaited(
        store.hydrate([k]).then((_) {
          if (_disposed || _key != k) return;
          _value = store.get<T>(k) ?? defaultValue;
          _ready = true;
          notifyListeners();
        }),
      );
    }
  }

  void setKey(String? nextKey) {
    if (nextKey == _key) return;
    _key = nextKey;
    _attach();
    if (!_disposed) notifyListeners();
  }

  void setValue(T next) {
    _value = next;
    _ready = true;
    final k = _key;
    if (k != null) {
      store.set(k, next);
    } else if (!_disposed) {
      notifyListeners();
    }
  }

  void updateValue(T Function(T? current) updater) => setValue(updater(_value));

  void removeValue() {
    _value = defaultValue;
    _ready = true;
    final k = _key;
    if (k != null) {
      store.remove(k);
    } else if (!_disposed) {
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _stop?.call();
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 14: Theme bindings (useTheme, useThemeProvider, useCurrentTheme,
//          useThemeMode, useThemeColors)
// ---------------------------------------------------------------------------

class ThemeBinding extends ChangeNotifier {
  ThemeBinding(this.controller) {
    _stop = controller.subscribe((_) {
      if (!_disposed) notifyListeners();
    });
  }

  final ThemeController controller;
  late final VoidCallback _stop;
  bool _disposed = false;

  ThemeSpec get theme => controller.getTheme();
  String get themeName => theme.name;
  String get mode => theme.brightness == Brightness.dark ? 'dark' : 'light';
  Map<String, dynamic> get colors =>
      theme.tokens['colors'] as Map<String, dynamic>;

  Future<void> setTheme(String name) => controller.setTheme(name);
  Future<void> toggleTheme() => controller.toggleMode();

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 15: Native bindings (useDevice, usePlatform, usePush,
//          useCapacitorApp, useVersion)
// ---------------------------------------------------------------------------

class PushBinding extends ChangeNotifier {
  PushBinding(this.provider, {bool checkOnMount = false})
    : _checkOnMount = checkOnMount {
    if (checkOnMount) unawaited(_probePermission());
  }

  final PushProvider provider;
  bool _checkOnMount;
  PushPermission? _permission;
  PushToken? _token;
  bool _loading = false;
  Object? _error;
  int _badge = 0;
  bool _disposed = false;
  final List<ValueChanged<Map<String, Object?>>> _notificationListeners = [];
  final List<ValueChanged<Map<String, Object?>>> _actionListeners = [];
  final List<ValueChanged<PushToken>> _tokenListeners = [];

  PushPermission? get permission => _permission;
  PushToken? get token => _token;
  bool get loading => _loading;
  Object? get error => _error;
  int get badge => _badge;

  void setCheckOnMount(bool enabled) {
    if (_checkOnMount == enabled) return;
    _checkOnMount = enabled;
    if (enabled) unawaited(_probePermission());
  }

  Future<void> _probePermission() async {
    try {
      final status = await provider.checkPermission();
      if (!_disposed) {
        _permission = status;
        notifyListeners();
      }
    } catch (_) {
      // Failing checkOnMount leaves permission unset without crashing.
    }
  }

  Future<PushPermission> checkPermission() async {
    final status = await provider.checkPermission();
    if (!_disposed) {
      _permission = status;
      notifyListeners();
    }
    return status;
  }

  Future<PushPermission> requestPermission() async {
    final status = await provider.requestPermission();
    if (!_disposed) {
      _permission = status;
      notifyListeners();
    }
    return status;
  }

  Future<PushToken> register({String? vapidPublicKey}) async {
    _loading = true;
    _error = null;
    if (!_disposed) notifyListeners();
    try {
      final registered = await provider.register(
        vapidPublicKey: vapidPublicKey,
      );
      if (!_disposed) {
        _token = registered;
        _loading = false;
        notifyListeners();
        for (final listener in _tokenListeners.toList()) {
          listener(registered);
        }
      }
      return registered;
    } catch (err) {
      if (!_disposed) {
        _loading = false;
        _error = err;
        notifyListeners();
      }
      rethrow;
    }
  }

  Future<void> unregister() async {
    await provider.unregister();
    if (!_disposed) {
      _token = null;
      notifyListeners();
    }
  }

  void setBadge(int count) {
    _badge = count;
    if (!_disposed) notifyListeners();
  }

  void clearBadge() => setBadge(0);

  VoidCallback onNotification(ValueChanged<Map<String, Object?>> listener) {
    _notificationListeners.add(listener);
    return () => _notificationListeners.remove(listener);
  }

  VoidCallback onAction(ValueChanged<Map<String, Object?>> listener) {
    _actionListeners.add(listener);
    return () => _actionListeners.remove(listener);
  }

  VoidCallback onTokenChange(ValueChanged<PushToken> listener) {
    _tokenListeners.add(listener);
    return () => _tokenListeners.remove(listener);
  }

  void emitNotification(
    Map<String, Object?> payload, {
    bool foreground = true,
  }) {
    final event = {...payload, 'foreground': foreground};
    for (final listener in _notificationListeners.toList()) {
      listener(event);
    }
  }

  void emitAction(Map<String, Object?> payload) {
    for (final listener in _actionListeners.toList()) {
      listener(payload);
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _notificationListeners.clear();
    _actionListeners.clear();
    _tokenListeners.clear();
    super.dispose();
  }
}

class CapacitorAppBinding extends ChangeNotifier {
  CapacitorAppBinding({
    this.isNative = false,
    this.pushProvider,
    this.enablePush = false,
    this.deepLinks = false,
    this.launchUrl,
    this.subscribeDeepLinks,
    this.onDeepLink,
    this.onReady,
    this.onWarning,
    bool autoInitialize = true,
  }) {
    if (autoInitialize) {
      unawaited(initialize());
    }
  }

  final bool isNative;
  final PushProvider? pushProvider;
  final bool enablePush;
  final bool deepLinks;
  final Future<String?> Function()? launchUrl;
  final VoidCallback Function(ValueChanged<String> onUrl)? subscribeDeepLinks;
  final ValueChanged<String>? onDeepLink;
  final VoidCallback? onReady;
  final ValueChanged<Object>? onWarning;

  bool _ready = false;
  bool _disposed = false;
  VoidCallback? _stopDeepLinks;

  bool get ready => _ready;

  Future<void> initialize() async {
    _stopDeepLinks?.call();
    _stopDeepLinks = null;
    if (enablePush && pushProvider != null) {
      try {
        await pushProvider!.register();
      } catch (err) {
        onWarning?.call(err);
      }
    }
    if (deepLinks && onDeepLink != null) {
      if (launchUrl != null) {
        try {
          final initial = await launchUrl!();
          if (!_disposed && initial != null && initial.isNotEmpty) {
            onDeepLink!(initial);
          }
        } catch (err) {
          onWarning?.call(err);
        }
      }
      if (!_disposed && subscribeDeepLinks != null) {
        _stopDeepLinks = subscribeDeepLinks!((url) {
          if (!_disposed) onDeepLink?.call(url);
        });
      }
    }
    if (_disposed) return;
    _ready = true;
    notifyListeners();
    onReady?.call();
  }

  @override
  void dispose() {
    _disposed = true;
    _stopDeepLinks?.call();
    _stopDeepLinks = null;
    super.dispose();
  }
}

class VersionBinding extends ChangeNotifier {
  VersionBinding(this.provider) {
    provider.addListener(_onChanged);
  }

  final VersionProvider provider;
  bool _disposed = false;

  VersionInfo get current => provider.current;
  VersionInfo? get newVersion => provider.available;
  bool get isChecking => provider.checking;
  bool get isUpdateAvailable => provider.available != null;
  bool get isServiceWorkerWaiting => provider.waiting;
  DateTime? get lastChecked => provider.lastChecked;

  Future<bool> checkForUpdates() => provider.checkForUpdates();
  void applyUpdate({bool force = false}) => provider.applyUpdate(force: force);
  void dismissUpdate() => provider.dismissUpdate();
  void startPeriodicChecks({
    Duration interval = const Duration(minutes: 5),
    bool immediate = false,
  }) => provider.startPeriodicChecks(interval: interval, immediate: immediate);
  void stopPeriodicChecks() => provider.stopPeriodicChecks();

  void _onChanged() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    provider.removeListener(_onChanged);
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 16: Chat & AI Models bindings
// ---------------------------------------------------------------------------

final Map<String, ({AIModelCatalog? catalog, Object? error})> _aiModelsCache =
    {};

void resetAIModelsCache() => _aiModelsCache.clear();

class AIModelsBinding extends ChangeNotifier {
  AIModelsBinding(this.http, {this.projectId, this.path = 'ai/models'}) {
    unawaited(_load());
  }

  final HttpProvider http;
  final String? projectId;
  final String path;

  AIModelCatalog? _catalog;
  bool _loading = true;
  Object? _error;
  bool _disposed = false;

  List<AppModelDefinition> get models => _catalog?.models ?? const [];
  Map<String, String>? get defaults => _catalog?.defaults;
  AppModelDefinition? get freeTier => _catalog?.freeTier;
  bool get loading => _loading;
  Object? get error => _error;

  String get _cacheKey => '$path::${projectId ?? ''}';

  Future<void> _load() async {
    final cached = _aiModelsCache[_cacheKey];
    if (cached != null) {
      _catalog = cached.catalog;
      _error = cached.error;
      _loading = false;
      if (!_disposed) notifyListeners();
      return;
    }
    try {
      final catalog = await loadAIModelCatalog(
        http,
        path: path,
        projectId: projectId,
      );
      _aiModelsCache[_cacheKey] = (catalog: catalog, error: null);
      if (!_disposed) {
        _catalog = catalog;
        _loading = false;
        notifyListeners();
      }
    } catch (err) {
      _aiModelsCache[_cacheKey] = (catalog: null, error: err);
      if (!_disposed) {
        _error = err;
        _loading = false;
        notifyListeners();
      }
    }
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

final Map<String, List<ChatMessage>> _chatStores = {};

void resetChatBindingsForTests() => _chatStores.clear();

class ChatBinding extends ChangeNotifier {
  ChatBinding(
    this.provider, {
    String scopeKey = 'default',
    bool loadOnMount = true,
    this.onModeChange,
    this.onConversationId,
    this.onFileChange,
  }) : _scopeKey = scopeKey {
    _messages = List<ChatMessage>.from(_chatStores[_scopeKey] ?? const []);
    if (loadOnMount) unawaited(loadHistory());
  }

  final ChatProvider provider;
  String _scopeKey;
  final ValueChanged<String>? onModeChange;
  final ValueChanged<String>? onConversationId;
  final ValueChanged<String>? onFileChange;

  List<ChatMessage> _messages = [];
  bool _isLoading = false;
  String? _error;
  AiJson? _errorMeta;
  String _mode = 'build';
  bool _fastMode = false;
  String? _statusLabel;
  bool _disposed = false;

  List<ChatMessage> get messages => List.unmodifiable(_messages);
  List<ChatMessage> get queuedMessages =>
      List.unmodifiable(_messages.where((m) => m.queued));
  bool get isLoading => _isLoading;
  String? get error => _error;
  AiJson? get errorMeta => _errorMeta;
  String get mode => _mode;
  bool get fastMode => _fastMode;
  String? get statusLabel => _statusLabel;

  void _syncStore() {
    _chatStores[_scopeKey] = List<ChatMessage>.from(_messages);
    if (!_disposed) notifyListeners();
  }

  void setScope(String nextScope) {
    if (nextScope == _scopeKey) return;
    _scopeKey = nextScope;
    _messages = List<ChatMessage>.from(_chatStores[_scopeKey] ?? const []);
    _error = null;
    _errorMeta = null;
    if (!_disposed) notifyListeners();
  }

  Future<void> loadHistory() async {
    try {
      final history = await provider.loadHistory();
      _messages = convergeHistory(_messages, history);
      final meta = provider.metadata;
      if (meta['mode'] is String) _mode = meta['mode'] as String;
      if (meta['fastMode'] is bool) _fastMode = meta['fastMode'] as bool;
      _syncStore();
    } catch (_) {
      // Failed history loads are swallowed without surfacing an error.
    }
  }

  void reconcileHistory(List<ChatMessage> serverHistory) {
    _messages = convergeHistory(_messages, serverHistory);
    _syncStore();
  }

  Future<void> send(ChatTurn turn) async {
    _error = null;
    _errorMeta = null;
    final now = DateTime.now().millisecondsSinceEpoch;
    if (!turn.suppressUserMessage) {
      _messages.add(
        ChatMessage(
          turn.id ?? 'user-$now',
          'user',
          turn.message,
          timestamp: now,
          metadata: {
            if (turn.attachments.isNotEmpty) 'attachments': turn.attachments,
            if (turn.automatic) 'automatic': true,
          },
        ),
      );
    }
    final assistantId = 'assistant-${now + 1}';
    var content = '';
    _messages.add(
      ChatMessage(
        assistantId,
        'assistant',
        '',
        timestamp: now + 1,
        streaming: true,
      ),
    );
    _isLoading = true;
    _syncStore();

    try {
      await provider.send(turn, (event) {
        switch (event.type) {
          case 'text':
          case 'delta':
            content += event.payload['content'] as String? ?? '';
            _replaceMessage(
              assistantId,
              (m) => ChatMessage(
                m.id,
                m.role,
                content,
                timestamp: m.timestamp,
                streaming: true,
                toolCalls: m.toolCalls,
                blocks: m.blocks,
                metadata: m.metadata,
              ),
            );
          case 'mode':
            final next = event.payload['mode'] as String?;
            if (next != null) setMode(next);
          case 'conversation':
            final cid = event.payload['conversationId'] as String?;
            if (cid != null) onConversationId?.call(cid);
          case 'file_diff':
            final path = event.payload['path'] as String?;
            if (path != null) onFileChange?.call(path);
          case 'status':
            _statusLabel = event.payload['label'] as String?;
          case 'error':
            _error = event.payload['message'] as String? ?? 'Error';
            if (event.payload['limitType'] != null) {
              _errorMeta = event.payload;
            }
        }
        _syncStore();
      });
    } catch (err) {
      _error = err.toString();
    } finally {
      _replaceMessage(assistantId, (m) => m.withStreaming(false));
      _messages.removeWhere(
        (m) =>
            m.id == assistantId &&
            m.content.isEmpty &&
            m.blocks.isEmpty &&
            m.toolCalls.isEmpty,
      );
      _isLoading = false;
      _statusLabel = null;
      _syncStore();
    }
  }

  void _replaceMessage(
    String id,
    ChatMessage Function(ChatMessage current) update,
  ) {
    final idx = _messages.indexWhere((m) => m.id == id);
    if (idx >= 0) _messages[idx] = update(_messages[idx]);
  }

  void setMode(String next) {
    if (_mode == next) return;
    _mode = next;
    onModeChange?.call(next);
    if (!_disposed) notifyListeners();
  }

  void setFastMode(bool next) {
    if (_fastMode == next) return;
    _fastMode = next;
    if (!_disposed) notifyListeners();
  }

  void appendCompleteMessage(ChatMessage message) {
    if (_messages.any((m) => m.id == message.id)) return;
    _messages.add(message);
    _syncStore();
  }

  void appendCardMessage(String id, AiJson cardEvent, {int? timestamp}) {
    if (_messages.any((m) => m.id == id)) return;
    _messages.add(
      ChatMessage(
        id,
        'assistant',
        '',
        timestamp: timestamp ?? DateTime.now().millisecondsSinceEpoch,
        metadata: {'cardEvent': cardEvent},
      ),
    );
    _syncStore();
  }

  void clearQueuedForFile(String path) {
    _messages.removeWhere((m) => m.queued && m.metadata['file'] == path);
    _syncStore();
  }

  void abort() {
    provider.abort();
    _isLoading = false;
    _syncStore();
  }

  Future<void> clearHistory() async {
    await provider.clearHistory();
    _messages.clear();
    _error = null;
    _errorMeta = null;
    _syncStore();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

// ---------------------------------------------------------------------------
// Area 17: IDE bindings (useWorkspace, usePreview, useEditor)
// ---------------------------------------------------------------------------

class WorkspaceBinding extends ChangeNotifier {
  WorkspaceBinding(this.provider) {
    _stop = provider.subscribe((_) {
      if (!_disposed) notifyListeners();
    });
  }

  final WorkspaceProvider provider;
  late final VoidCallback _stop;
  bool _disposed = false;

  WorkspaceState get state => provider.state;
  WorkspaceLayout get layout => state.layout;
  String? get activePanel => state.activePanel;
  Set<String> get collapsedPanels => state.collapsedPanels;
  bool get isFullscreen => state.isFullscreen;

  void setLayout(WorkspaceLayout layout) => provider.setLayout(layout);
  void togglePanel(String id) => provider.togglePanel(id);
  void resizePanel(String id, double size) => provider.resizePanel(id, size);
  void setActivePanel(String id) => provider.setActivePanel(id);
  void resetLayout() => provider.resetLayout();

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}

class PreviewBinding extends ChangeNotifier {
  PreviewBinding(this.provider) {
    _stop = provider.subscribe((_) {
      if (!_disposed) notifyListeners();
    });
  }

  final PreviewProvider provider;
  late final VoidCallback _stop;
  bool _disposed = false;

  PreviewState get state => provider.state;

  void setUrl(String url) => provider.setUrl(url);
  void refresh() => provider.refresh();
  void setDevice(DeviceFrame device) => provider.setDevice(device);
  void navigateTo(String path) => provider.navigateTo(path);
  void recordNavigation(String url, {bool replace = false}) =>
      provider.recordNavigation(url, replace: replace);
  void back() => provider.back();
  void forward() => provider.forward();
  Future<bool> openExternal() => provider.openExternal();

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}

class EditorBinding extends ChangeNotifier {
  EditorBinding(this.provider) {
    _stop = provider.subscribe(() {
      if (!_disposed) notifyListeners();
    });
  }

  final EditorProvider provider;
  late final VoidCallback _stop;
  bool _disposed = false;

  List<EditorTab> get tabs => provider.tabs;
  EditorTab? get activeFile => provider.activeTab;
  EditorDiffTab? get diffTab => provider.diffTab;

  void openFile(
    String path, {
    String content = '',
    String? language,
    bool preview = false,
  }) => provider.openFile(
    path,
    content: content,
    language: language,
    preview: preview,
  );
  void closeFile(String path) => provider.closeFile(path);
  String? getContent([String? path]) => provider.getContent(path);
  void setContent(String content, {String? path}) =>
      provider.setContent(content, path: path);
  void setActiveTab(String path) => provider.setActiveTab(path);
  void openDiff(EditorDiffTab diff) => provider.openDiff(diff);
  void closeDiff() => provider.closeDiff();
  void pinTab(String path) => provider.pinTab(path);
  void mount(Object host) => provider.mount(host);
  void focus() => provider.focus();
  void addExtraLib(String content, String filePath) =>
      provider.addExtraLib(content, filePath);
  VoidCallback onFixWithAI(ValueChanged<EditorFixRequest> callback) =>
      provider.onFixWithAI(callback);

  @override
  void dispose() {
    _disposed = true;
    _stop();
    super.dispose();
  }
}
