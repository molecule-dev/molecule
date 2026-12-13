import 'dart:math' show Random;
import 'dart:typed_data';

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

/// Configuration for a biometric authentication prompt.
class BiometricAuthOptions {
  const BiometricAuthOptions({
    required this.reason,
    this.title,
    this.subtitle,
    this.allowDeviceCredential = false,
    this.cancelTitle,
    this.fallbackTitle,
    this.maxAttempts,
  });

  final String reason;
  final String? title;
  final String? subtitle;
  final bool allowDeviceCredential;
  final String? cancelTitle;
  final String? fallbackTitle;
  final int? maxAttempts;
}

typedef WebAuthnCredentialRequest = ({
  Uint8List challenge,
  String rpId,
  String userVerification,
  int timeoutMs,
});

typedef BiometricsTranslate = String Function(
  String key, {
  String? defaultValue,
});

abstract interface class BiometricsProvider {
  Future<BiometricAvailability> checkAvailability();
  Future<BiometricResult> authenticate(
    String reason, {
    String? title,
    String? subtitle,
    bool allowDeviceCredential = false,
    String? cancelTitle,
    String? fallbackTitle,
    int? maxAttempts,
  });
  Future<bool> isDeviceSecure();
  Future<String> getBiometricType();
}

extension BiometricsOperations on BiometricsProvider {
  Future<BiometricResult> authenticateWithOptions(
    BiometricAuthOptions options,
  ) => authenticate(
    options.reason,
    title: options.title,
    subtitle: options.subtitle,
    allowDeviceCredential: options.allowDeviceCredential,
    cancelTitle: options.cancelTitle,
    fallbackTitle: options.fallbackTitle,
    maxAttempts: options.maxAttempts,
  );
}

String _defaultBiometricsTranslate(String key, {String? defaultValue}) =>
    t(key, defaultValue: defaultValue);

String _localizedBiometricDescription(
  String type,
  String? reason,
  BiometricsTranslate translate,
) {
  if (type != 'none') {
    return switch (type) {
      'face' => translate('biometrics.face', defaultValue: 'Face'),
      'fingerprint' => translate(
        'biometrics.fingerprint',
        defaultValue: 'Fingerprint',
      ),
      'iris' => translate('biometrics.iris', defaultValue: 'Iris'),
      _ => translate('biometrics.$type', defaultValue: type),
    };
  }
  return switch (reason) {
    'no_hardware' => translate(
      'biometrics.error.noHardware',
      defaultValue: 'No biometric hardware',
    ),
    'not_enrolled' => translate(
      'biometrics.error.notEnrolled',
      defaultValue: 'No biometrics enrolled',
    ),
    'permission_denied' => translate(
      'biometrics.error.permissionDenied',
      defaultValue: 'Permission denied',
    ),
    'not_available' => translate(
      'biometrics.error.notAvailable',
      defaultValue: 'Biometrics not available',
    ),
    _ => translate('biometrics.none', defaultValue: 'None'),
  };
}

bool _isPermissionDeniedText(String text) {
  final lower = text.toLowerCase();
  return lower.contains('notallowederror') ||
      lower.contains('permission_denied') ||
      lower.contains('permission denied') ||
      lower.contains('permission');
}

String _extractErrorMessage(Object error) {
  if (error is Exception) {
    final text = error.toString();
    const prefix = 'Exception: ';
    if (text.startsWith(prefix)) return text.substring(prefix.length);
    return text;
  }
  return error.toString();
}

class NativeBiometrics implements BiometricsProvider {
  NativeBiometrics({
    LocalAuthentication? api,
    Future<bool> Function(BiometricAuthOptions options)? authenticateHandler,
    BiometricsTranslate? translate,
  }) : _api = api ?? LocalAuthentication(),
       _authenticateHandler = authenticateHandler,
       _translate = translate ?? _defaultBiometricsTranslate;
  final LocalAuthentication _api;
  final Future<bool> Function(BiometricAuthOptions options)?
  _authenticateHandler;
  final BiometricsTranslate _translate;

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
    } catch (e) {
      reason = _isPermissionDeniedText(e.toString())
          ? 'permission_denied'
          : 'not_available';
    }
    return (
      available: available,
      biometricType: type,
      description: _localizedBiometricDescription(type, reason, _translate),
      hasEnrolled: available,
      reason: reason,
    );
  }

  @override
  Future<BiometricResult> authenticate(
    String reason, {
    String? title,
    String? subtitle,
    bool allowDeviceCredential = false,
    String? cancelTitle,
    String? fallbackTitle,
    int? maxAttempts,
  }) async {
    if (reason.trim().isEmpty) throw ArgumentError.value(reason, 'reason');
    if (maxAttempts != null && maxAttempts < 1) {
      throw ArgumentError.value(maxAttempts, 'maxAttempts');
    }
    final options = BiometricAuthOptions(
      reason: reason,
      title: title,
      subtitle: subtitle,
      allowDeviceCredential: allowDeviceCredential,
      cancelTitle: cancelTitle,
      fallbackTitle: fallbackTitle,
      maxAttempts: maxAttempts,
    );
    final attempts = maxAttempts ?? 1;
    for (var attempt = 0; attempt < attempts; attempt++) {
      try {
        final ok = _authenticateHandler != null
            ? await _authenticateHandler(options)
            : await _api.authenticate(
                localizedReason: reason,
                biometricOnly: !allowDeviceCredential,
              );
        if (ok) {
          return (success: true, errorCode: null, errorMessage: null);
        }
      } on LocalAuthException catch (e) {
        final description = e.description;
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
          _ =>
            description != null && _isPermissionDeniedText(description)
                ? 'permission_denied'
                : 'unknown',
        };
        return (success: false, errorCode: code, errorMessage: description);
      } catch (e) {
        final message = _extractErrorMessage(e);
        final lower = message.toLowerCase();
        if (lower.contains('cancel') || lower.contains('abort')) {
          return (
            success: false,
            errorCode: 'user_cancel',
            errorMessage: _translate(
              'biometrics.error.userCancel',
              defaultValue: 'User cancelled authentication',
            ),
          );
        }
        if (_isPermissionDeniedText(message)) {
          return (
            success: false,
            errorCode: 'permission_denied',
            errorMessage: _translate(
              'biometrics.error.permissionDenied',
              defaultValue: 'Permission denied',
            ),
          );
        }
        return (success: false, errorCode: 'unknown', errorMessage: message);
      }
    }
    return (success: false, errorCode: 'unknown', errorMessage: null);
  }
}

/// Pure WebAuthn biometrics logic decoupled from browser JS bindings so it can
/// be shared by [WebBiometrics] and tested directly on the Dart VM.
class WebAuthnBiometrics implements BiometricsProvider {
  WebAuthnBiometrics({
    required bool Function() isSupported,
    required Future<bool> Function() isPlatformAuthenticatorAvailable,
    required Future<Object?> Function(WebAuthnCredentialRequest request)
    getCredential,
    required String Function() userAgent,
    required String Function() hostname,
    Uint8List Function(int length)? randomBytes,
    BiometricsTranslate? translate,
  }) : _isSupported = isSupported,
       _isPlatformAuthenticatorAvailable = isPlatformAuthenticatorAvailable,
       _getCredential = getCredential,
       _userAgent = userAgent,
       _hostname = hostname,
       _randomBytes = randomBytes ?? _secureRandomBytes,
       _translate = translate ?? _defaultBiometricsTranslate;

  final bool Function() _isSupported;
  final Future<bool> Function() _isPlatformAuthenticatorAvailable;
  final Future<Object?> Function(WebAuthnCredentialRequest request)
  _getCredential;
  final String Function() _userAgent;
  final String Function() _hostname;
  final Uint8List Function(int length) _randomBytes;
  final BiometricsTranslate _translate;

  static Uint8List _secureRandomBytes(int length) {
    final rng = Random.secure();
    return Uint8List.fromList(
      List<int>.generate(length, (_) => rng.nextInt(256)),
    );
  }

  String _msg(String key, String defaultValue) =>
      _translate(key, defaultValue: defaultValue);

  ({String biometricType, String description}) detectPlatformBiometric(
    String userAgent,
  ) {
    final ua = userAgent.toLowerCase();
    if (ua.contains('iphone') || ua.contains('ipad')) {
      if (ua.contains('iphone x') || ua.contains('iphone 1')) {
        return (
          biometricType: 'face',
          description: _msg('biometrics.device.faceId', 'Face ID'),
        );
      }
      return (
        biometricType: 'fingerprint',
        description: _msg('biometrics.device.touchId', 'Touch ID'),
      );
    }
    if (ua.contains('mac')) {
      return (
        biometricType: 'fingerprint',
        description: _msg('biometrics.device.touchId', 'Touch ID'),
      );
    }
    if (ua.contains('windows hello')) {
      return (
        biometricType: 'face',
        description: _msg('biometrics.device.windowsHello', 'Windows Hello'),
      );
    }
    return (
      biometricType: 'fingerprint',
      description: _msg('biometrics.device.fingerprint', 'Fingerprint'),
    );
  }

  BiometricResult mapWebAuthnError(Object error) {
    final message = _extractErrorMessage(error);
    final lower = message.toLowerCase();
    if (lower.contains('cancel') || lower.contains('abort')) {
      return (
        success: false,
        errorCode: 'user_cancel',
        errorMessage: _msg(
          'biometrics.error.userCancel',
          'User cancelled authentication',
        ),
      );
    }
    if (message.contains('NotAllowedError') ||
        lower.contains('notallowederror') ||
        lower.contains('permission_denied') ||
        lower.contains('permission denied')) {
      return (
        success: false,
        errorCode: 'permission_denied',
        errorMessage: _msg(
          'biometrics.error.permissionDenied',
          'Permission denied',
        ),
      );
    }
    return (
      success: false,
      errorCode: 'unknown',
      errorMessage: message.isEmpty
          ? _msg('biometrics.error.unknown', 'Unknown error')
          : message,
    );
  }

  @override
  Future<BiometricAvailability> checkAvailability() async {
    if (!_isSupported()) {
      return (
        available: false,
        biometricType: 'none',
        description: _msg(
          'biometrics.error.notSupported',
          'WebAuthn not supported',
        ),
        hasEnrolled: false,
        reason: 'no_hardware',
      );
    }
    try {
      final available = await _isPlatformAuthenticatorAvailable();
      if (!available) {
        return (
          available: false,
          biometricType: 'none',
          description: _msg(
            'biometrics.error.noPlatformAuth',
            'No platform authenticator',
          ),
          hasEnrolled: false,
          reason: 'no_hardware',
        );
      }
      final detected = detectPlatformBiometric(_userAgent());
      return (
        available: true,
        biometricType: detected.biometricType,
        description: detected.description,
        hasEnrolled: true,
        reason: null,
      );
    } catch (e) {
      return (
        available: false,
        biometricType: 'none',
        description: _msg(
          'biometrics.error.checkFailed',
          'Error checking availability',
        ),
        hasEnrolled: false,
        reason: _isPermissionDeniedText(e.toString())
            ? 'permission_denied'
            : 'not_available',
      );
    }
  }

  @override
  Future<BiometricResult> authenticate(
    String reason, {
    String? title,
    String? subtitle,
    bool allowDeviceCredential = false,
    String? cancelTitle,
    String? fallbackTitle,
    int? maxAttempts,
  }) async {
    if (!_isSupported()) {
      return (
        success: false,
        errorCode: 'biometric_not_available',
        errorMessage: _msg(
          'biometrics.error.notSupported',
          'WebAuthn not supported',
        ),
      );
    }
    try {
      final challenge = _randomBytes(32);
      final credential = await _getCredential((
        challenge: challenge,
        rpId: _hostname(),
        userVerification: 'required',
        timeoutMs: 60000,
      ));
      if (credential != null) {
        return (success: true, errorCode: null, errorMessage: null);
      }
      return (
        success: false,
        errorCode: 'unknown',
        errorMessage: _msg(
          'biometrics.error.noCredential',
          'No credential returned',
        ),
      );
    } catch (e) {
      return mapWebAuthnError(e);
    }
  }

  @override
  Future<bool> isDeviceSecure() async {
    if (!_isSupported()) return false;
    try {
      return await _isPlatformAuthenticatorAvailable();
    } catch (_) {
      return false;
    }
  }

  @override
  Future<String> getBiometricType() async =>
      (await checkAvailability()).biometricType;
}
