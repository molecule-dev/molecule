import 'package:local_auth/local_auth.dart';
import 'package:molecule_core/molecule_core.dart';

const biometricsBond = Bond<BiometricsProvider>('biometrics');

typedef BiometricAvailability = ({
  bool available,
  String biometricType,
  String description,
  bool hasEnrolled,
  String? reason,
});
typedef BiometricResult = ({
  bool success,
  String? errorCode,
  String? errorMessage,
});

abstract interface class BiometricsProvider {
  Future<BiometricAvailability> checkAvailability();
  Future<BiometricResult> authenticate(
    String reason, {
    bool allowDeviceCredential = false,
  });
  Future<bool> isDeviceSecure();
  Future<String> getBiometricType();
}

class NativeBiometrics implements BiometricsProvider {
  NativeBiometrics({LocalAuthentication? api})
    : _api = api ?? LocalAuthentication();
  final LocalAuthentication _api;
  @override
  Future<bool> isDeviceSecure() async {
    try {
      return await _api.isDeviceSupported();
    } catch (_) {
      return false;
    }
  }

  @override
  Future<String> getBiometricType() async =>
      (await checkAvailability()).biometricType;
  @override
  Future<BiometricAvailability> checkAvailability() async {
    String? reason;
    var available = false;
    var type = 'none';
    try {
      if (!await _api.canCheckBiometrics) {
        reason = 'no_hardware';
      } else {
        final enrolled = await _api.getAvailableBiometrics();
        available = enrolled.isNotEmpty;
        if (!available) reason = 'not_enrolled';
        for (final mode in [
          BiometricType.face,
          BiometricType.fingerprint,
          BiometricType.iris,
        ]) {
          if (enrolled.contains(mode)) {
            type = mode.name;
            break;
          }
        }
      }
    } catch (_) {
      reason = 'not_available';
    }
    return (
      available: available,
      biometricType: type,
      description: t('biometrics.$type', defaultValue: type),
      hasEnrolled: available,
      reason: reason,
    );
  }

  @override
  Future<BiometricResult> authenticate(
    String reason, {
    bool allowDeviceCredential = false,
  }) async {
    if (reason.trim().isEmpty) throw ArgumentError.value(reason);
    try {
      final ok = await _api.authenticate(
        localizedReason: reason,
        biometricOnly: !allowDeviceCredential,
      );
      return (
        success: ok,
        errorCode: ok ? null : 'unknown',
        errorMessage: null,
      );
    } on LocalAuthException catch (e) {
      final code = switch (e.code) {
        LocalAuthExceptionCode.userCanceled => 'user_cancel',
        LocalAuthExceptionCode.userRequestedFallback => 'user_fallback',
        LocalAuthExceptionCode.systemCanceled ||
        LocalAuthExceptionCode.timeout => 'system_cancel',
        LocalAuthExceptionCode.temporaryLockout ||
        LocalAuthExceptionCode.biometricLockout => 'lockout',
        LocalAuthExceptionCode.noBiometricsEnrolled ||
        LocalAuthExceptionCode.noCredentialsSet => 'biometric_not_enrolled',
        LocalAuthExceptionCode.noBiometricHardware ||
        LocalAuthExceptionCode.biometricHardwareTemporarilyUnavailable =>
          'biometric_not_available',
        _ => 'unknown',
      };
      return (success: false, errorCode: code, errorMessage: e.description);
    } catch (_) {
      return (success: false, errorCode: 'unknown', errorMessage: null);
    }
  }
}
