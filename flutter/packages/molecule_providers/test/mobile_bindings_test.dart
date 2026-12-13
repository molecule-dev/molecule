import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/framework_bindings.dart';
import 'package:molecule_providers/src/mobile_bindings.dart';
import 'package:molecule_providers/src/state.dart';

void main() {
  testWidgets(
    'AppStateBinding tracks Flutter lifecycle transitions and injectable sources and cleans up on dispose',
    (tester) async {
      final source = ValueNotifier<MobileAppState>(MobileAppState.active);
      final fromSource = AppStateBinding(source: source);
      final states = <MobileAppState>[fromSource.appState];
      fromSource.addListener(() => states.add(fromSource.appState));

      expect(fromSource.isActive, isTrue);
      source.value = MobileAppState.inactive;
      expect(fromSource.isActive, isFalse);
      source.value = MobileAppState.background;
      source.value = MobileAppState.active;
      expect(states, [
        MobileAppState.active,
        MobileAppState.inactive,
        MobileAppState.background,
        MobileAppState.active,
      ]);
      fromSource.dispose();
      source.value = MobileAppState.background;
      expect(states, hasLength(4));
      source.dispose();

      // Live WidgetsBinding lifecycle integration
      final live = AppStateBinding();
      expect(live.appState, MobileAppState.active);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      expect(live.appState, MobileAppState.background);
      expect(live.isActive, isFalse);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      expect(live.appState, MobileAppState.active);
      expect(live.isActive, isTrue);
      live.dispose();
    },
  );

  testWidgets(
    'BackHandlerBinding and BackHandlerScope intercept hardware back in LIFO order and respect enabled state',
    (tester) async {
      final registry = BackHandlerRegistry();
      final trace = <String>[];
      var modalOpen = true;

      final root = BackHandlerBinding(() {
        trace.add('root');
        return false;
      }, registry: registry);
      final modal = BackHandlerBinding(() {
        trace.add('modal');
        if (modalOpen) {
          modalOpen = false;
          return true;
        }
        return false;
      }, registry: registry);

      // Modal handler intercepts first
      expect(registry.dispatchBackPress(), isTrue);
      expect(trace, ['modal']);

      // Second press falls through to root
      expect(registry.dispatchBackPress(), isFalse);
      expect(trace, ['modal', 'modal', 'root']);

      // Disabled handler is skipped
      modal.setEnabled(false);
      expect(registry.dispatchBackPress(), isFalse);
      expect(trace.last, 'root');

      modal.dispose();
      root.dispose();
      expect(registry.length, 0);

      // Widget BackHandlerScope lifecycle
      var scopeHandled = 0;
      await tester.pumpWidget(
        Directionality(
          textDirection: TextDirection.ltr,
          child: BackHandlerScope(
            registry: registry,
            onBack: () {
              scopeHandled++;
              return true;
            },
            child: const Text('Screen'),
          ),
        ),
      );
      expect(registry.dispatchBackPress(), isTrue);
      expect(scopeHandled, 1);

      await tester.pumpWidget(const SizedBox());
      expect(registry.length, 0);
    },
  );

  testWidgets(
    'KeyboardHeightBinding tracks keyboard visibility and height from sources and clamps negative values',
    (tester) async {
      final source = ValueNotifier<double>(0);
      final kb = KeyboardHeightBinding(source: source);
      expect(kb.keyboardHeight, 0);
      expect(kb.isKeyboardVisible, isFalse);

      source.value = 312.5;
      expect(kb.keyboardHeight, 312.5);
      expect(kb.isKeyboardVisible, isTrue);

      source.value = -20;
      expect(kb.keyboardHeight, 0);
      expect(kb.isKeyboardVisible, isFalse);

      kb.dispose();
      source.dispose();

      // Metrics-backed default binding starts hidden
      final metricsKb = KeyboardHeightBinding();
      expect(metricsKb.keyboardHeight, 0);
      expect(metricsKb.isKeyboardVisible, isFalse);
      metricsKb.dispose();
    },
  );

  testWidgets(
    'SafeAreaScope, useSafeArea and MobileMoleculeProvider resolve explicit insets, MediaQuery fallback, zero fallback and compose Molecule services',
    (tester) async {
      // Without SafeAreaScope or MediaQuery -> silently returns zero insets
      late SafeAreaInsetsData readZero;
      await tester.pumpWidget(
        Builder(
          builder: (context) {
            readZero = useSafeArea(context);
            return const SizedBox();
          },
        ),
      );
      expect(readZero, SafeAreaInsetsData.zero);

      // MediaQuery fallback when SafeAreaScope is absent
      late SafeAreaInsetsData readMedia;
      await tester.pumpWidget(
        MediaQuery(
          data: const MediaQueryData(
            padding: EdgeInsets.fromLTRB(4, 44, 4, 34),
          ),
          child: Builder(
            builder: (context) {
              readMedia = useSafeArea(context);
              return const SizedBox();
            },
          ),
        ),
      );
      expect(
        readMedia,
        const SafeAreaInsetsData(top: 44, right: 4, bottom: 34, left: 4),
      );

      // MobileMoleculeProvider composes SafeAreaScope + BackHandlerScope + MoleculeProvider
      final registry = BackHandlerRegistry();
      var backCalls = 0;
      late SafeAreaInsetsData scopedInsets;
      late StateProvider resolvedState;
      const expectedInsets = SafeAreaInsetsData(
        top: 59,
        right: 0,
        bottom: 34,
        left: 0,
      );
      await tester.pumpWidget(
        Directionality(
          textDirection: TextDirection.ltr,
          child: MobileMoleculeProvider(
            safeAreaInsets: expectedInsets,
            backRegistry: registry,
            onHardwareBack: () {
              backCalls++;
              return true;
            },
            state: const ValueNotifierStateProvider(),
            child: Builder(
              builder: (context) {
                scopedInsets = useSafeArea(context);
                resolvedState = MoleculeScope.requireState(context);
                return const Text('Mobile App');
              },
            ),
          ),
        ),
      );
      expect(scopedInsets, expectedInsets);
      expect(scopedInsets.edgeInsets, const EdgeInsets.fromLTRB(0, 59, 0, 34));
      expect(resolvedState, isA<ValueNotifierStateProvider>());
      expect(registry.dispatchBackPress(), isTrue);
      expect(backCalls, 1);

      // Headless SafeAreaBinding
      final binding = SafeAreaBinding();
      expect(binding.insets, SafeAreaInsetsData.zero);
      binding.update(expectedInsets);
      expect(binding.insets, expectedInsets);
      binding.dispose();
    },
  );
}
