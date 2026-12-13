import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

import 'chat.dart';
import 'forms.dart';
import 'framework_bindings.dart';
import 'live_preview.dart';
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

/// Foreground / background lifecycle state mirroring `@molecule/app-react-native`'s `useAppState`.
enum MobileAppState { active, background, inactive }

MobileAppState _fromLifecycle(AppLifecycleState? state) => switch (state) {
  AppLifecycleState.resumed || null => MobileAppState.active,
  AppLifecycleState.inactive ||
  AppLifecycleState.hidden => MobileAppState.inactive,
  AppLifecycleState.paused ||
  AppLifecycleState.detached => MobileAppState.background,
};

/// Reactive app foreground/background state binding (`useAppState`).
/// Observes Flutter's [WidgetsBinding] lifecycle events (or an optional
/// injectable [source] for headless testing) and falls back to
/// [MobileAppState.active] when no binding is initialized.
class AppStateBinding extends ChangeNotifier with WidgetsBindingObserver {
  AppStateBinding({ValueListenable<MobileAppState>? source})
    : _source = source {
    if (source != null) {
      _state = source.value;
      source.addListener(_onSourceChanged);
    } else {
      try {
        final binding = WidgetsBinding.instance;
        _state = _fromLifecycle(binding.lifecycleState);
        binding.addObserver(this);
        _observing = true;
      } catch (_) {
        _state = MobileAppState.active;
      }
    }
  }

  final ValueListenable<MobileAppState>? _source;
  MobileAppState _state = MobileAppState.active;
  bool _observing = false;
  bool _disposed = false;

  MobileAppState get appState => _state;
  bool get isActive => _state == MobileAppState.active;

  void _update(MobileAppState next) {
    if (_disposed || next == _state) return;
    _state = next;
    notifyListeners();
  }

  void _onSourceChanged() => _update(_source!.value);

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) =>
      _update(_fromLifecycle(state));

  @override
  void dispose() {
    _disposed = true;
    _source?.removeListener(_onSourceChanged);
    if (_observing) {
      WidgetsBinding.instance.removeObserver(this);
      _observing = false;
    }
    super.dispose();
  }
}

/// Dispatch bus for Android/hardware back button interception (`useBackHandler`).
class BackHandlerRegistry {
  final List<BackHandlerBinding> _handlers = [];

  void _add(BackHandlerBinding binding) {
    _handlers.add(binding);
  }

  void _remove(BackHandlerBinding binding) {
    _handlers.remove(binding);
  }

  /// Dispatches a hardware back press in LIFO order. Returns `true` if any
  /// enabled handler consumed the back event.
  bool dispatchBackPress() {
    for (final binding in _handlers.reversed.toList()) {
      if (binding.enabled && binding.handler()) return true;
    }
    return false;
  }

  int get length => _handlers.length;
}

/// Hardware back button handler binding (`useBackHandler`).
/// Integrates with both [WidgetsBindingObserver.didPopRoute] and an optional
/// [BackHandlerRegistry]. Returning `true` from [handler] prevents default back
/// navigation; returning `false` lets it proceed.
class BackHandlerBinding with WidgetsBindingObserver {
  BackHandlerBinding(
    this.handler, {
    bool enabled = true,
    BackHandlerRegistry? registry,
  }) : _enabled = enabled,
       _registry = registry {
    if (registry != null) {
      registry._add(this);
    } else {
      try {
        WidgetsBinding.instance.addObserver(this);
        _observing = true;
      } catch (_) {
        _observing = false;
      }
    }
  }

  final bool Function() handler;
  final BackHandlerRegistry? _registry;
  bool _enabled;
  bool _observing = false;
  bool _disposed = false;

  bool get enabled => _enabled && !_disposed;

  void setEnabled(bool next) {
    _enabled = next;
  }

  @override
  Future<bool> didPopRoute() async => enabled && handler();

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _registry?._remove(this);
    if (_observing) {
      WidgetsBinding.instance.removeObserver(this);
      _observing = false;
    }
  }
}

/// Declarative widget wrapper for [BackHandlerBinding].
class BackHandlerScope extends StatefulWidget {
  const BackHandlerScope({
    super.key,
    required this.onBack,
    required this.child,
    this.enabled = true,
    this.registry,
  });

  final bool Function() onBack;
  final bool enabled;
  final BackHandlerRegistry? registry;
  final Widget child;

  @override
  State<BackHandlerScope> createState() => _BackHandlerScopeState();
}

class _BackHandlerScopeState extends State<BackHandlerScope> {
  BackHandlerBinding? _binding;

  void _attach() {
    _binding?.dispose();
    _binding = BackHandlerBinding(
      () => widget.onBack(),
      enabled: widget.enabled,
      registry: widget.registry,
    );
  }

  @override
  void initState() {
    super.initState();
    _attach();
  }

  @override
  void didUpdateWidget(BackHandlerScope oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.registry, widget.registry)) {
      _attach();
    } else {
      _binding?.setEnabled(widget.enabled);
    }
  }

  @override
  void dispose() {
    _binding?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

/// Soft keyboard visibility and height binding (`useKeyboardHeight`).
/// Reads the active view's bottom `viewInsets` (or an optional [source]) and
/// falls back to `0.0` / hidden when unavailable.
class KeyboardHeightBinding extends ChangeNotifier with WidgetsBindingObserver {
  KeyboardHeightBinding({ValueListenable<double>? source}) : _source = source {
    if (source != null) {
      _height = source.value.clamp(0.0, double.infinity).toDouble();
      source.addListener(_onSourceChanged);
    } else {
      try {
        final binding = WidgetsBinding.instance;
        _height = _readMetricsHeight(binding);
        binding.addObserver(this);
        _observing = true;
      } catch (_) {
        _height = 0.0;
      }
    }
  }

  final ValueListenable<double>? _source;
  double _height = 0.0;
  bool _observing = false;
  bool _disposed = false;

  double get keyboardHeight => _height;
  bool get isKeyboardVisible => _height > 0.0;

  static double _readMetricsHeight(WidgetsBinding binding) {
    final views = binding.platformDispatcher.views;
    if (views.isEmpty) return 0.0;
    final view = views.first;
    final dpr = view.devicePixelRatio;
    if (dpr <= 0) return 0.0;
    final bottom = view.viewInsets.bottom / dpr;
    return bottom > 0 ? bottom : 0.0;
  }

  void _update(double next) {
    final normalized = next.isFinite && next > 0 ? next : 0.0;
    if (_disposed || normalized == _height) return;
    _height = normalized;
    notifyListeners();
  }

  void _onSourceChanged() => _update(_source!.value);

  @override
  void didChangeMetrics() {
    if (_observing) _update(_readMetricsHeight(WidgetsBinding.instance));
  }

  @override
  void dispose() {
    _disposed = true;
    _source?.removeListener(_onSourceChanged);
    if (_observing) {
      WidgetsBinding.instance.removeObserver(this);
      _observing = false;
    }
    super.dispose();
  }
}

/// Safe area inset values in logical pixels (`SafeAreaInsets`).
class SafeAreaInsetsData {
  const SafeAreaInsetsData({
    this.top = 0,
    this.right = 0,
    this.bottom = 0,
    this.left = 0,
  });

  static const zero = SafeAreaInsetsData();

  final double top, right, bottom, left;

  EdgeInsets get edgeInsets => EdgeInsets.fromLTRB(left, top, right, bottom);

  @override
  bool operator ==(Object other) =>
      other is SafeAreaInsetsData &&
      other.top == top &&
      other.right == right &&
      other.bottom == bottom &&
      other.left == left;

  @override
  int get hashCode => Object.hash(top, right, bottom, left);
}

/// Inherited safe-area provider matching `SafeAreaProvider` + `useSafeArea`.
class SafeAreaScope extends InheritedWidget {
  const SafeAreaScope({super.key, required this.insets, required super.child});

  final SafeAreaInsetsData insets;

  static SafeAreaInsetsData of(BuildContext context) {
    final scoped = context.dependOnInheritedWidgetOfExactType<SafeAreaScope>();
    if (scoped != null) return scoped.insets;
    final media = MediaQuery.maybePaddingOf(context);
    if (media != null) {
      return SafeAreaInsetsData(
        top: media.top,
        right: media.right,
        bottom: media.bottom,
        left: media.left,
      );
    }
    return SafeAreaInsetsData.zero;
  }

  @override
  bool updateShouldNotify(SafeAreaScope oldWidget) =>
      insets != oldWidget.insets;
}

/// Reads safe area insets from [SafeAreaScope] or [MediaQuery], silently
/// falling back to [SafeAreaInsetsData.zero] when neither is mounted.
SafeAreaInsetsData useSafeArea(BuildContext context) =>
    SafeAreaScope.of(context);

/// Reactive safe area controller for non-widget / headless consumers.
class SafeAreaBinding extends ChangeNotifier {
  SafeAreaBinding([SafeAreaInsetsData initial = SafeAreaInsetsData.zero])
    : _insets = initial;

  SafeAreaInsetsData _insets;
  SafeAreaInsetsData get insets => _insets;

  void update(SafeAreaInsetsData next) {
    if (next == _insets) return;
    _insets = next;
    notifyListeners();
  }
}

/// Mobile-specific root provider composing [SafeAreaScope], optional
/// [BackHandlerScope], and [MoleculeProvider] — mirroring `@molecule/app-react-native`.
class MobileMoleculeProvider extends StatelessWidget {
  const MobileMoleculeProvider({
    super.key,
    required this.child,
    this.safeAreaInsets,
    this.onHardwareBack,
    this.backRegistry,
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
  final SafeAreaInsetsData? safeAreaInsets;
  final bool Function()? onHardwareBack;
  final BackHandlerRegistry? backRegistry;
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
    Widget tree = MoleculeProvider(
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
      awaitSession: awaitSession,
      sessionFallback: sessionFallback,
      child: child,
    );
    if (onHardwareBack != null) {
      tree = BackHandlerScope(
        onBack: onHardwareBack!,
        registry: backRegistry,
        child: tree,
      );
    }
    if (safeAreaInsets != null) {
      tree = SafeAreaScope(insets: safeAreaInsets!, child: tree);
    }
    return tree;
  }
}
