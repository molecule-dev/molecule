import 'dart:ui' show FlutterView;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

const statusBarBond = Bond<StatusBarProvider>('status-bar');

enum StatusPreset { light, dark, transparent, hidden }

typedef StatusCapabilities = ({
  bool supported,
  bool canSetBackgroundColor,
  bool canSetStyle,
  bool canSetVisibility,
  bool canSetOverlay,
  bool supportsAnimation,
});
typedef StatusState = ({
  bool visible,
  Color background,
  Brightness style,
  bool overlay,
  double height,
});

abstract interface class StatusBarProvider implements Listenable {
  StatusState get state;
  StatusCapabilities get capabilities;
  Future<void> configure({
    bool? visible,
    Color? background,
    Brightness? style,
    bool? overlay,
  });
}

extension StatusBarActions on StatusBarProvider {
  Future<void> show() => this.configure(visible: true);
  Future<void> hide() => this.configure(visible: false);
  Future<void> matchColor(Color color) => this.configure(
    background: color,
    style: isLightColor(color) ? Brightness.dark : Brightness.light,
  );
  Future<void> applyPreset(StatusPreset preset) => switch (preset) {
    StatusPreset.hidden => hide(),
    StatusPreset.transparent => this.configure(
      visible: true,
      overlay: true,
      background: Colors.transparent,
      style: Brightness.light,
    ),
    StatusPreset.light => this.configure(
      visible: true,
      overlay: false,
      background: MoleculeTheme.light().colorScheme.surface,
      style: Brightness.dark,
    ),
    StatusPreset.dark => this.configure(
      visible: true,
      overlay: false,
      background: MoleculeTheme.dark().colorScheme.surface,
      style: Brightness.light,
    ),
  };
}

bool isLightColor(Color color) =>
    color.r * .299 + color.g * .587 + color.b * .114 > .5;

/// Uses app-owned layout for edge-to-edge Android and iOS, where the OS
/// may ignore requests to directly recolor the status bar.
class NativeStatusBar extends ChangeNotifier
    with WidgetsBindingObserver
    implements StatusBarProvider {
  NativeStatusBar(
    this.view, {
    this.navigationVisible = true,
    Brightness? initialStyle,
    Color? initialBackground,
  }) {
    if (initialStyle != null) _style = initialStyle;
    if (initialBackground != null && capabilities.canSetBackgroundColor)
      _background = initialBackground;
    if (capabilities.canSetStyle &&
        (initialStyle != null ||
            (initialBackground != null && capabilities.canSetBackgroundColor)))
      SystemChrome.setSystemUIOverlayStyle(statusOverlayStyle(state));
    WidgetsBinding.instance.addObserver(this);
  }
  final FlutterView view;
  final bool navigationVisible;
  bool _visible = true, _overlay = false;
  Color _background = Colors.transparent;
  Brightness _style = Brightness.dark;
  @override
  StatusState get state => (
    visible: _visible,
    background: _background,
    style: _style,
    overlay: _overlay,
    height: view.viewPadding.top / view.devicePixelRatio,
  );
  @override
  StatusCapabilities get capabilities {
    final mobile =
        !kIsWeb &&
        {
          TargetPlatform.android,
          TargetPlatform.iOS,
        }.contains(defaultTargetPlatform);
    return (
      supported: mobile,
      canSetBackgroundColor:
          mobile && defaultTargetPlatform == TargetPlatform.android,
      canSetStyle: mobile,
      canSetVisibility: mobile,
      canSetOverlay: mobile && defaultTargetPlatform == TargetPlatform.android,
      supportsAnimation: false,
    );
  }

  @override
  Future<void> configure({
    bool? visible,
    Color? background,
    Brightness? style,
    bool? overlay,
  }) async {
    if (visible != null && capabilities.canSetVisibility) {
      await SystemChrome.setEnabledSystemUIMode(
        SystemUiMode.manual,
        overlays: [
          if (visible) SystemUiOverlay.top,
          if (navigationVisible) SystemUiOverlay.bottom,
        ],
      );
    }
    _visible = visible ?? _visible;
    _background = background ?? _background;
    _style = style ?? _style;
    _overlay = overlay ?? _overlay;
    if (capabilities.canSetStyle)
      SystemChrome.setSystemUIOverlayStyle(statusOverlayStyle(state));
    notifyListeners();
  }

  @override
  void didChangeMetrics() => notifyListeners();
  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }
}

SystemUiOverlayStyle statusOverlayStyle(StatusState state) =>
    SystemUiOverlayStyle(
      statusBarColor: state.background,
      statusBarIconBrightness: state.style,
      statusBarBrightness: state.style == Brightness.dark
          ? Brightness.light
          : Brightness.dark,
    );

class StatusBarLayout extends StatelessWidget {
  const StatusBarLayout({super.key, required this.bar, required this.child});
  final StatusBarProvider bar;
  final Widget child;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: bar,
    builder: (context, _) {
      final s = bar.state;
      return AnnotatedRegion<SystemUiOverlayStyle>(
        value: statusOverlayStyle(s),
        child: ColoredBox(
          color: s.background,
          child: Padding(
            padding: EdgeInsets.only(
              top: s.visible && !s.overlay ? s.height : 0,
            ),
            child: MediaQuery.removePadding(
              context: context,
              removeTop: !s.overlay,
              child: child,
            ),
          ),
        ),
      );
    },
  );
}
