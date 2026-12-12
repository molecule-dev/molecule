import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

void main() {
  tearDown(reset);
  test('orientation conversion normalizes angles for both natural axes', () {
    for (final portrait in [true, false]) {
      for (final angle in [-90, 0, 90, 180, 270, 360]) {
        final type = orientationFromAngle(angle, naturalPortrait: portrait);
        expect(
          angleFromOrientation(type, naturalPortrait: portrait),
          angle % 360,
        );
        expect(orientationMatchesLock(type, OrientationLock.any), isTrue);
        expect(
          orientationMatchesLock(type, OrientationLock.portrait),
          type.isPortrait,
        );
        expect(
          orientationMatchesLock(type, OrientationLock.landscape),
          type.isLandscape,
        );
        expect(
          orientationMatchesLock(
            type,
            OrientationLock.values.byName(type.name),
          ),
          isTrue,
        );
      }
    }
    expect(orientationFromAngle(-90), OrientationType.landscapeSecondary);
  });
  testWidgets(
    'orientation actions restore nested locks after errors and reject unsupported devices',
    (tester) async {
      final requests = <List<DeviceOrientation>>[];
      bond(
        orientationBond,
        ViewOrientation(
          tester.view,
          allowLock: true,
          request: (value) async => requests.add(value),
        ),
      );
      final p = getProvider(orientationBond);
      expect((await p.getCapabilities()).canLock, isTrue);
      await p.lockPortrait();
      await expectLater(
        p.withOrientation<void>(OrientationLock.landscape, () async {
          expect((await p.getState()).lockType, OrientationLock.landscape);
          throw StateError('failed');
        }),
        throwsStateError,
      );
      expect(requests.last, [
        DeviceOrientation.portraitUp,
        DeviceOrientation.portraitDown,
      ]);
      expect(await p.isLocked(), isTrue);
      await p.unlock();
      expect(
        await p.withOrientation(OrientationLock.portraitPrimary, () => 42),
        42,
      );
      expect(requests.last, isEmpty);
      expect(await p.isLocked(), isFalse);
      final unsupported = ViewOrientation(tester.view, allowLock: false);
      expect((await unsupported.getCapabilities()).supportedLockTypes, isEmpty);
      await expectLater(unsupported.lockLandscape(), throwsUnsupportedError);
    },
  );
  testWidgets(
    'view metrics and sensor angles notify only transitions and cancel listeners',
    (tester) async {
      final view = tester.view;
      addTearDown(view.resetPhysicalSize);
      addTearDown(view.resetDevicePixelRatio);
      view.devicePixelRatio = 2;
      view.physicalSize = const Size(1000, 600);
      final provider = ViewOrientation(
        view,
        allowLock: true,
        request: (_) async {},
      );
      final events = <OrientationChange>[];
      final cancel = provider.onChange(events.add);
      addTearDown(cancel);
      expect((await provider.getDimensions()).width, 500);
      await provider.lockCurrent();
      expect((await provider.getState()).lockType, OrientationLock.landscape);
      view.physicalSize = const Size(600, 1000);
      await tester.pump();
      expect(events.single.previous, OrientationType.landscape);
      expect(events.single.currentAngle, 0);
      cancel();
      view.physicalSize = const Size(1000, 600);
      await tester.pump();
      expect(events, hasLength(1));
      var angle = 90;
      final rotated = ViewOrientation(view, rotation: () => angle);
      addTearDown(rotated.onChange(events.add));
      angle = 270;
      rotated.didChangeMetrics();
      expect(events.last.current, OrientationType.landscapeSecondary);
      expect(events.last.previousAngle, 90);
    },
  );
}
