import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

Widget host(Widget child) =>
    MaterialApp(theme: MoleculeTheme.light(), home: child);
void main() {
  testWidgets(
    'mobile keyboard measures remaining viewport and dismisses without forcing focus',
    (tester) async {
      tester.view.devicePixelRatio = 2;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetViewInsets);
      final keyboard = NativeKeyboard(tester.view, focusDriven: true);
      addTearDown(keyboard.dispose);
      final calls = <String>[];
      final messenger = tester.binding.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(SystemChannels.textInput, (
        call,
      ) async {
        calls.add(call.method);
        return null;
      });
      addTearDown(
        () =>
            messenger.setMockMethodCallHandler(SystemChannels.textInput, null),
      );
      expect(keyboard.capabilities.canShowHide, isFalse);
      await keyboard.toggle();
      expect(calls, isEmpty);
      final total = keyboard.state.screenHeight;
      tester.view.viewInsets = const FakeViewPadding(bottom: 300);
      expect(keyboard.state.screenHeight, total - 150);
      await keyboard.toggle();
      expect(calls, ['TextInput.hide']);
    },
  );
  testWidgets(
    'mobile status bar applies initial platform style and limits background to Android',
    (tester) async {
      final calls = <MethodCall>[];
      final messenger = tester.binding.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        calls.add(call);
        return null;
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
      );
      final android = defaultTargetPlatform == TargetPlatform.android;
      final color = MoleculeTheme.dark().colorScheme.surface;
      final style = android ? Brightness.light : Brightness.dark;
      final bar = NativeStatusBar(
        tester.view,
        initialStyle: style,
        initialBackground: color,
      );
      addTearDown(bar.dispose);
      await tester.idle();
      expect(bar.capabilities.canSetBackgroundColor, android);
      expect(bar.capabilities.canSetOverlay, android);
      expect(bar.state.background, android ? color : Colors.transparent);
      expect(bar.state.style, style);
      expect(
        calls
            .where((c) => c.method == 'SystemChrome.setSystemUIOverlayStyle')
            .last
            .arguments['statusBarIconBrightness'],
        style.toString(),
      );
    },
    variant: const TargetPlatformVariant(<TargetPlatform>{
      TargetPlatform.android,
      TargetPlatform.iOS,
    }),
  );
  testWidgets('keyboard reports logical opening, resizing and closing once', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);
    final keyboard = NativeKeyboard(tester.view);
    addTearDown(keyboard.dispose);
    final events = <Object>[], calls = <String>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.textInput, (call) async {
      calls.add(call.method);
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.textInput, null),
    );
    keyboard.onShow((height) => events.add('show $height'));
    keyboard.onHide(() => events.add('hide'));
    final cancel = keyboard.onHeightChange(events.add);
    await keyboard.toggle();
    tester.view.viewInsets = const FakeViewPadding(bottom: 320);
    expect(keyboard.state.height, 160);
    await keyboard.toggle();
    tester.view.viewInsets = const FakeViewPadding(bottom: 400);
    cancel();
    tester.view.resetViewInsets();
    expect(events, ['show 160.0', 160, 200, 'hide']);
    expect(calls, ['TextInput.show', 'TextInput.hide']);
  });
  testWidgets('keyboard accessory, style, scroll and resizing are controlled', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);
    final keyboard = NativeKeyboard(tester.view);
    addTearDown(keyboard.dispose);
    await tester.pumpWidget(
      host(
        KeyboardAware(
          keyboard: keyboard,
          accessory: const Text('Done'),
          builder: (_, k) => Material(
            child: TextField(
              keyboardAppearance: k.style,
              scrollPadding: k.scrollPadding,
            ),
          ),
        ),
      ),
    );
    expect(find.text('Done'), findsNothing);
    tester.view.viewInsets = const FakeViewPadding(bottom: 120);
    keyboard
      ..setStyle(Brightness.dark)
      ..setScroll(true, padding: 12);
    await tester.pump();
    expect(find.text('Done'), findsOneWidget);
    final field = tester.widget<TextField>(find.byType(TextField));
    expect(field.scrollPadding, const EdgeInsets.all(12));
    expect(field.keyboardAppearance, Brightness.dark);
    expect(
      find.byWidgetPredicate(
        (w) => w is Padding && w.padding == const EdgeInsets.only(bottom: 120),
      ),
      findsOneWidget,
    );
    keyboard
      ..setAccessoryBar(false)
      ..setResizeMode(KeyboardResizeMode.none)
      ..setScroll(false);
    await tester.pump();
    expect(find.text('Done'), findsNothing);
    expect(keyboard.scrollPadding, EdgeInsets.zero);
    expect(
      find.byWidgetPredicate(
        (w) => w is Padding && w.padding == const EdgeInsets.only(bottom: 120),
      ),
      findsNothing,
    );
  });
  testWidgets(
    'splash handles launch, cancellation, auto hide and spinner changes',
    (tester) async {
      const tick = Duration(milliseconds: 100);
      final p = FlutterSplash(
        launch: true,
        config: const SplashConfig(
          showSpinner: true,
          launchDuration: tick,
          fadeOut: tick,
        ),
      );
      addTearDown(p.dispose);
      await tester.pumpWidget(
        host(
          SplashOverlay(
            provider: p,
            logo: const Text('Mark'),
            child: const Text('Home'),
          ),
        ),
      );
      expect(p.capabilities.configurable, isTrue);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      await tester.pump(tick);
      expect(p.animating, isTrue);
      expect(p.showing, isFalse);
      p.configure(
        const SplashConfig(
          showSpinner: true,
          spinner: SplashSpinner.horizontal,
        ),
      );
      final showing = p.show(fadeIn: tick, autoHide: false);
      await tester.pump(tick);
      await showing;
      expect(find.byType(LinearProgressIndicator), findsOneWidget);
      await tester.pump(const Duration(seconds: 4));
      expect(p.visible, isTrue);
      await p.hide(fadeOut: Duration.zero);
      await tester.pump();
      expect(find.text('Mark'), findsNothing);
      expect(p.visible, isFalse);
    },
  );
  testWidgets('splash waits for concurrent work, resets and cleans up errors', (
    tester,
  ) async {
    final p = FlutterSplash(
      config: const SplashConfig(fadeOut: Duration.zero, autoHide: false),
    );
    addTearDown(p.dispose);
    final tasks = SplashController(p)
      ..startTask('one')
      ..startTask('two');
    await p.show();
    await tasks.completeTask('two');
    expect(tasks.pendingCount, 1);
    expect(p.visible, isTrue);
    await tasks.completeTask('one');
    expect(p.visible, isFalse);
    tasks.reset();
    await p.show();
    await tasks.hideWhenReady(() => false);
    expect(p.visible, isTrue);
    await tasks.hideWhenReady(() => true);
    expect(p.visible, isFalse);
    final value = tasks.showForMinDuration(
      const Duration(seconds: 1),
      () async => 42,
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 999));
    expect(p.visible, isTrue);
    await tester.pump(const Duration(milliseconds: 1));
    expect(await value, 42);
    expect(p.visible, isFalse);
    await expectLater(
      tasks.showForMinDuration(
        Duration.zero,
        () async => throw StateError('failed'),
      ),
      throwsStateError,
    );
    await tester.pump();
    expect(p.visible, isFalse);
  });
  testWidgets(
    'status bar sends system overlays, matches contrast and reserves safe area',
    (tester) async {
      tester.view.devicePixelRatio = 2;
      tester.view.viewPadding = const FakeViewPadding(top: 48);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetViewPadding);
      final bar = NativeStatusBar(tester.view);
      addTearDown(bar.dispose);
      final messenger = tester.binding.defaultBinaryMessenger,
          calls = <MethodCall>[];
      messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        calls.add(call);
        return null;
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
      );
      await bar.applyPreset(StatusPreset.light);
      expect(bar.state.height, 24);
      expect(bar.state.style, Brightness.dark);
      await tester.pumpWidget(
        host(StatusBarLayout(bar: bar, child: const Text('Body'))),
      );
      expect(tester.getTopLeft(find.text('Body')).dy, 24);
      await bar.applyPreset(StatusPreset.transparent);
      await tester.pump();
      expect(tester.getTopLeft(find.text('Body')).dy, 0);
      await bar.matchColor(Colors.black);
      expect(bar.state.style, Brightness.light);
      await bar.matchColor(Colors.white);
      expect(bar.state.style, Brightness.dark);
      await bar.hide();
      expect(bar.state.visible, isFalse);
      expect(
        calls
            .where((c) => c.method == 'SystemChrome.setEnabledSystemUIOverlays')
            .last
            .arguments,
        ['SystemUiOverlay.bottom'],
      );
      await bar.applyPreset(StatusPreset.dark);
      expect(bar.state.visible, isTrue);
      expect(bar.state.style, Brightness.light);
      expect(
        calls
            .where((c) => c.method == 'SystemChrome.setEnabledSystemUIOverlays')
            .last
            .arguments,
        ['SystemUiOverlay.top', 'SystemUiOverlay.bottom'],
      );
    },
  );
}
