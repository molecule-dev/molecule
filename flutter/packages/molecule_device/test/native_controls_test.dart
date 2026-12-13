import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:local_auth/local_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';
import 'package:screen_brightness/screen_brightness.dart';

class Screen implements ScreenBrightness {
  double level = .75;
  final writes = <double>[];
  bool automatic = true;
  @override
  Future<double> get application async => level;
  @override
  Future<bool> get hasApplicationScreenBrightnessChanged async => !automatic;
  @override
  Future<void> setApplicationScreenBrightness(double value) async {
    automatic = false;
    writes.add(value);
    level = value;
  }

  @override
  Future<void> resetApplicationScreenBrightness() async {
    automatic = true;
    level = .75;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class Sensor implements LocalAuthentication {
  bool hardware = true;
  bool? only;
  List<BiometricType> enrolled = [BiometricType.face];
  LocalAuthExceptionCode? error;
  @override
  Future<bool> get canCheckBiometrics async => hardware;
  @override
  Future<bool> isDeviceSupported() async => true;
  @override
  Future<List<BiometricType>> getAvailableBiometrics() async => enrolled;
  @override
  Future<bool> authenticate({
    required String localizedReason,
    Iterable<Object> authMessages = const [],
    bool biometricOnly = false,
    bool sensitiveTransaction = true,
    bool persistAcrossBackgrounding = false,
  }) async {
    only = biometricOnly;
    if (error != null) throw LocalAuthException(code: error!);
    return true;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  tearDown(reset);
  test('brightness clamps input and restores previous brightness after failed work', () async {
    final screen = Screen();
    bond(brightnessBond, NativeBrightness(screen: screen));
    final light = getProvider(brightnessBond);
    expect(brightnessPercentage(.456), 46);
    expect(brightnessFromPercentage(45), .45);
    await expectLater(
      light.withBrightness(3, () async {
        expect(screen.level, 1);
        throw StateError('failed');
      }),
      throwsStateError,
    );
    expect(screen.level, .75);
    await light.setMax();
    await light.increase();
    expect(screen.level, 1);
    await light.setMin();
    await light.decrease();
    expect(screen.level, 0);
    await light.setHalf();
    expect(screen.level, .5);
    await light.setAutoBrightness(true);
    expect(await light.isAutoBrightness(), isTrue);
    await expectLater(light.setBrightness(double.nan), throwsArgumentError);
  });
  testWidgets(
    'brightness animation eases toward its target and can be stopped',
    (tester) async {
      final screen = Screen();
      final controller = BrightnessController(NativeBrightness(screen: screen));
      final task = controller.animateTo(
        0,
        duration: const Duration(milliseconds: 48),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 16));
      expect(screen.writes.single, inExclusiveRange(0, .5));
      controller.stop();
      await tester.pump(const Duration(milliseconds: 100));
      await task;
      expect(screen.writes, hasLength(1));
      expect(controller.isAnimating, isFalse);
      await controller.animateTo(.45, duration: Duration.zero);
      expect(screen.level, .45);
    },
  );
  test('biometrics distinguishes hardware, enrollment, modality and secure devices', () async {
    final sensor = Sensor();
    bond(biometricsBond, NativeBiometrics(api: sensor));
    final provider = getProvider(biometricsBond);
    expect(await provider.getBiometricType(), 'face');
    expect(await provider.isDeviceSecure(), isTrue);
    sensor.enrolled = [];
    expect((await provider.checkAvailability()).reason, 'not_enrolled');
    sensor.hardware = false;
    expect((await provider.checkAvailability()).reason, 'no_hardware');
  });
  test(
    'biometrics requires explicit fallback and maps cancellation and lockout',
    () async {
      final sensor = Sensor();
      final provider = NativeBiometrics(api: sensor);
      expect((await provider.authenticate('Confirm')).success, isTrue);
      expect(sensor.only, isTrue);
      await provider.authenticate('Confirm', allowDeviceCredential: true);
      expect(sensor.only, isFalse);
      for (final entry in {
        LocalAuthExceptionCode.userCanceled: 'user_cancel',
        LocalAuthExceptionCode.biometricLockout: 'lockout',
        LocalAuthExceptionCode.noBiometricsEnrolled: 'biometric_not_enrolled',
        LocalAuthExceptionCode.systemCanceled: 'system_cancel',
      }.entries) {
        sensor.error = entry.key;
        final result = await provider.authenticate('Confirm');
        expect(result.success, isFalse);
        expect(result.errorCode, entry.value);
      }
    },
  );
  const channel = MethodChannel('app_badge_plus');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  final writes = <int>[];
  bool supported = true;
  setUp(() {
    supported = true;
    writes.clear();
    messenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'isSupported') return supported;
      expect(call.method, 'updateBadge');
      final value = call.arguments['count'] as int;
      if (value == 13) throw PlatformException(code: 'failed');
      writes.add(value);
      return null;
    });
  });
  tearDown(() => messenger.setMockMethodCallHandler(channel, null));
  test(
    'badge queues increments, recovers from native failure and clears at zero',
    () async {
      bond(badgeBond, NativeBadge());
      final badge = getProvider(badgeBond);
      await badge.set(2);
      expect(await Future.wait([badge.increment(), badge.increment(2)]), [
        3,
        5,
      ]);
      await expectLater(badge.set(13), throwsA(isA<PlatformException>()));
      expect(await badge.get(), 5);
      expect(await badge.decrement(10), 0);
      await badge.clear();
      expect(writes, [2, 3, 5, 0, 0]);
      expect((await badge.getCapabilities()).canClear, isTrue);
    },
  );
  test(
    'badge prompts only when required and respects denied or missing support',
    () async {
      final requests = <bool>[];
      var permission = BadgePermission.prompt;
      final badge = NativeBadge(
        permission: (request) async {
          requests.add(request);
          return request ? BadgePermission.granted : permission;
        },
      );
      expect(await badge.setWithPermission(4), isTrue);
      expect(requests, [false, true]);
      permission = BadgePermission.denied;
      expect(await badge.setWithPermission(9), isFalse);
      expect((await badge.getState()).permissionGranted, isFalse);
      supported = false;
      expect(await badge.setWithPermission(6), isFalse);
      expect(writes, [4]);
    },
  );
  testWidgets(
    'badge periodic sync never overlaps or persists late results after cancellation',
    (tester) async {
      final pending = Completer<int>();
      int calls = 0;
      final stop = NativeBadge().syncBadge(() {
        calls++;
        return pending.future;
      });
      await tester.pump(const Duration(seconds: 12));
      expect(calls, 1);
      stop();
      pending.complete(5);
      await tester.pump();
      expect(writes, isEmpty);
    },
  );
}
