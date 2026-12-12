import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

const splashScreenBond = Bond<SplashScreenProvider>('splash-screen');

enum SplashSpinner { horizontal, small, large }

class SplashConfig {
  const SplashConfig({
    this.background,
    this.showSpinner = false,
    this.spinnerColor,
    this.spinner = SplashSpinner.small,
    this.autoHide = true,
    this.duration = const Duration(seconds: 3),
    this.fadeIn = Duration.zero,
    this.fadeOut = const Duration(milliseconds: 200),
    this.fit = BoxFit.contain,
    this.launchDuration,
    this.launchAutoHide,
  });
  final Color? background, spinnerColor;
  final bool showSpinner, autoHide;
  final SplashSpinner spinner;
  final Duration duration, fadeIn, fadeOut;
  final BoxFit fit;
  final Duration? launchDuration;
  final bool? launchAutoHide;
}

typedef SplashCapabilities = ({
  bool supported,
  bool spinnerSupported,
  bool configurable,
  bool dynamicBackground,
});

abstract interface class SplashScreenProvider implements Listenable {
  SplashCapabilities get capabilities;
  bool get visible;
  bool get animating;
  bool get showing;
  SplashConfig get config;
  Duration get transition;
  Future<void> show({
    bool? autoHide,
    Duration? duration,
    Duration? fadeIn,
    Duration? fadeOut,
  });
  Future<void> hide({Duration? fadeOut});
  void configure(SplashConfig config);
}

class FlutterSplash extends ChangeNotifier implements SplashScreenProvider {
  @override
  SplashCapabilities get capabilities => (
    supported: true,
    spinnerSupported: true,
    configurable: true,
    dynamicBackground: true,
  );
  FlutterSplash({
    SplashConfig config = const SplashConfig(),
    bool launch = false,
  }) : _config = config {
    if (launch)
      unawaited(
        show(duration: config.launchDuration, autoHide: config.launchAutoHide),
      );
  }
  SplashConfig _config;
  @override
  SplashConfig get config => _config;
  @override
  void configure(SplashConfig config) {
    _config = config;
    notifyListeners();
  }

  bool _visible = false, _showing = false;
  @override
  bool get visible => _visible;
  @override
  bool get showing => _showing;
  @override
  bool get animating => _transition != null;
  Duration _duration = Duration.zero;
  @override
  Duration get transition => _duration;
  Timer? _timer, _autoHide;
  Completer<void>? _transition;
  int _revision = 0;
  void _cancel() {
    _timer?.cancel();
    _autoHide?.cancel();
    _transition?.complete();
    _transition = null;
  }

  Future<void> _change(bool show, Duration duration) {
    _cancel();
    _showing = show;
    if (show) _visible = true;
    _duration = duration;
    final done = _transition = Completer<void>();
    void finish() {
      _transition = null;
      _visible = show;
      done.complete();
      notifyListeners();
    }

    if (duration <= Duration.zero) {
      finish();
    } else {
      _timer = Timer(duration, finish);
      notifyListeners();
    }
    return done.future;
  }

  @override
  Future<void> show({
    bool? autoHide,
    Duration? duration,
    Duration? fadeIn,
    Duration? fadeOut,
  }) async {
    final revision = ++_revision;
    await _change(true, fadeIn ?? config.fadeIn);
    if (revision == _revision && (autoHide ?? config.autoHide)) {
      _autoHide = Timer(
        duration ?? config.duration,
        () => hide(fadeOut: fadeOut),
      );
    }
  }

  @override
  Future<void> hide({Duration? fadeOut}) {
    _revision++;
    return _change(false, fadeOut ?? config.fadeOut);
  }

  @override
  void dispose() {
    _revision++;
    _cancel();
    super.dispose();
  }
}

class SplashOverlay extends StatelessWidget {
  const SplashOverlay({
    super.key,
    required this.provider,
    required this.child,
    required this.logo,
  });
  final SplashScreenProvider provider;
  final Widget child, logo;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: provider,
    builder: (context, _) {
      final style = provider.config, theme = MoleculeTheme.of(context);
      return Stack(
        fit: StackFit.expand,
        children: [
          ExcludeSemantics(
            excluding: provider.visible,
            child: IgnorePointer(ignoring: provider.visible, child: child),
          ),
          IgnorePointer(
            ignoring: !provider.visible,
            child: AnimatedOpacity(
              opacity: provider.showing ? 1 : 0,
              duration: provider.transition,
              child: provider.visible
                  ? ColoredBox(
                      color:
                          style.background ??
                          Theme.of(context).colorScheme.surface,
                      child: Stack(
                        fit: StackFit.expand,
                        children: [
                          FittedBox(fit: style.fit, child: logo),
                          if (style.showSpinner)
                            Align(
                              alignment: Alignment.bottomCenter,
                              child: SafeArea(
                                child: Padding(
                                  padding: EdgeInsets.all(theme.largeGap),
                                  child: Semantics(
                                    label: t(
                                      'common.loading',
                                      defaultValue: 'Loading...',
                                    ),
                                    child:
                                        style.spinner ==
                                            SplashSpinner.horizontal
                                        ? LinearProgressIndicator(
                                            color: style.spinnerColor,
                                          )
                                        : SizedBox.square(
                                            dimension:
                                                style.spinner ==
                                                    SplashSpinner.large
                                                ? theme.largeGap * 2
                                                : theme.largeGap,
                                            child: CircularProgressIndicator(
                                              color: style.spinnerColor,
                                            ),
                                          ),
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    )
                  : const SizedBox.shrink(),
            ),
          ),
        ],
      );
    },
  );
}

class SplashController {
  SplashController(this.provider);
  final SplashScreenProvider provider;
  final _pending = <String>{};
  bool _hidden = false;
  int get pendingCount => _pending.length;
  bool get isComplete => _pending.isEmpty;
  void startTask(String id) => _pending.add(id);
  Future<void> completeTask(String id) async {
    _pending.remove(id);
    if (isComplete && !_hidden) await forceHide();
  }

  Future<void> forceHide() async {
    _hidden = true;
    _pending.clear();
    await provider.hide();
  }

  void reset() {
    _pending.clear();
    _hidden = false;
  }

  Future<void> hideWhenReady(FutureOr<bool> Function() ready) async {
    if (await ready()) await forceHide();
  }

  Future<T> showForMinDuration<T>(
    Duration minimum,
    Future<T> Function() task,
  ) async {
    await provider.show(autoHide: false);
    final elapsed = Completer<void>();
    final timer = Timer(minimum, elapsed.complete);
    try {
      final result = await task();
      await elapsed.future;
      return result;
    } finally {
      timer.cancel();
      await provider.hide();
    }
  }
}

/// Holds the native launch screen until the application is ready. Construct
/// before runApp. Once released, use FlutterSplash for later overlays.
class LaunchSplash extends ChangeNotifier implements SplashScreenProvider {
  LaunchSplash({bool preventAutoHide = true})
    : _binding = WidgetsFlutterBinding.ensureInitialized() {
    if (preventAutoHide) {
      _hold();
    } else {
      _binding.addPostFrameCallback((_) {
        if (!_held && !_closed && _visible) {
          _visible = false;
          notifyListeners();
        }
      });
    }
  }
  final WidgetsBinding _binding;
  bool _held = false, _closed = false, _visible = true, _animating = false;
  @override
  bool get visible => _visible;
  @override
  bool get showing => _visible && !_animating;
  @override
  bool get animating => _animating;
  @override
  SplashCapabilities get capabilities => (
    supported: true,
    spinnerSupported: false,
    configurable: false,
    dynamicBackground: false,
  );
  @override
  SplashConfig get config => SplashConfig(autoHide: !_held);
  @override
  Duration get transition => Duration.zero;
  @override
  void configure(SplashConfig config) => throw UnsupportedError(
    'Configure the launch screen in platform resources',
  );
  void _hold() {
    if (_held) return;
    _binding.deferFirstFrame();
    _held = true;
  }

  void _release() {
    if (!_held) return;
    _binding.allowFirstFrame();
    _held = false;
  }

  @override
  Future<void> show({
    bool? autoHide,
    Duration? duration,
    Duration? fadeIn,
    Duration? fadeOut,
  }) async {
    if (!_visible || _closed || _animating)
      throw StateError('Launch screen has already been released');
    _hold();
  }

  @override
  Future<void> hide({Duration? fadeOut}) async {
    if (!_visible || _animating || _closed) return;
    _animating = true;
    notifyListeners();
    try {
      _release();
      _visible = false;
    } finally {
      _animating = false;
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _release();
    _closed = true;
    _visible = false;
    super.dispose();
  }
}
