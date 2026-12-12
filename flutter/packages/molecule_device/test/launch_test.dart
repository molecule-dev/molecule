import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/src/splash.dart';

void main() {
  testWidgets(
    'launch screen holds the first frame and releases only its own deferral',
    (tester) async {
      final binding = tester.binding;
      binding.resetFirstFrameSent();
      expect(binding.sendFramesToEngine, isTrue);
      binding.deferFirstFrame();
      final launch = LaunchSplash();
      addTearDown(launch.dispose);
      expect(launch.capabilities.configurable, isFalse);
      expect(launch.showing, isTrue);
      final events = <(bool, bool)>[];
      launch.addListener(() => events.add((launch.visible, launch.animating)));
      await launch.show();
      await launch.hide();
      await launch.hide();
      expect(events, [(true, true), (false, false)]);
      expect(binding.sendFramesToEngine, isFalse);
      binding.allowFirstFrame();
      expect(binding.sendFramesToEngine, isTrue);
      await expectLater(launch.show(), throwsStateError);
    },
  );
  testWidgets(
    'launch screen auto hide follows first frame and disposal never strands rendering',
    (tester) async {
      final binding = tester.binding;
      binding.resetFirstFrameSent();
      final auto = LaunchSplash(preventAutoHide: false);
      expect(auto.visible, isTrue);
      binding.scheduleFrame();
      await tester.pump();
      expect(auto.visible, isFalse);
      auto.dispose();
      binding.resetFirstFrameSent();
      final held = LaunchSplash(preventAutoHide: false);
      await held.show();
      expect(binding.sendFramesToEngine, isFalse);
      binding.scheduleFrame();
      await tester.pump();
      expect(held.visible, isTrue);
      held.dispose();
      expect(binding.sendFramesToEngine, isTrue);
    },
  );
}
