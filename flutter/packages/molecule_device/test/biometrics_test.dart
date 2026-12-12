import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:local_auth/local_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _FakeAuth implements LocalAuthentication {
  bool hardware = true;
  bool supported = true;
  bool throwOnCheck = false;
  Object? checkError;
  bool throwOnSupported = false;
  List<BiometricType> enrolled = [BiometricType.fingerprint];
  final results = <Object>[];
  final calls =
      <({String reason, Iterable<Object> messages, bool biometricOnly})>[];

  @override
  Future<bool> get canCheckBiometrics async {
    if (checkError != null) throw checkError!;
    if (throwOnCheck) throw StateError('check failed');
    return hardware;
  }

  @override
  Future<bool> isDeviceSupported() async {
    if (throwOnSupported) throw StateError('unsupported');
    return supported;
  }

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
    calls.add((
      reason: localizedReason,
      messages: authMessages,
      biometricOnly: biometricOnly,
    ));
    if (results.isNotEmpty) {
      final next = results.removeAt(0);
      if (next is bool) return next;
      throw next;
    }
    return true;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  tearDown(reset);

  test('NativeBiometrics supports BiometricAuthOptions, maxAttempts, permission_denied, and localized descriptions', () async {
    final auth = _FakeAuth();
    BiometricAuthOptions? capturedOptions;
    final provider = NativeBiometrics(
      api: auth,
      authenticateHandler: (opts) {
        capturedOptions = opts;
        return auth.authenticate(
          localizedReason: opts.reason,
          biometricOnly: !opts.allowDeviceCredential,
        );
      },
      translate: (key, {defaultValue}) => 'i18n:$key:${defaultValue ?? ''}',
    );
    bond(biometricsBond, provider);

    // Modality & localized descriptions
    auth.enrolled = [BiometricType.fingerprint];
    var avail = await provider.checkAvailability();
    expect(avail.available, isTrue);
    expect(avail.biometricType, 'fingerprint');
    expect(avail.description, 'i18n:biometrics.fingerprint:Fingerprint');

    auth.enrolled = [BiometricType.iris];
    avail = await provider.checkAvailability();
    expect(avail.biometricType, 'iris');
    expect(avail.description, 'i18n:biometrics.iris:Iris');

    auth.enrolled = [];
    avail = await provider.checkAvailability();
    expect(avail.reason, 'not_enrolled');
    expect(
      avail.description,
      'i18n:biometrics.error.notEnrolled:No biometrics enrolled',
    );

    auth.hardware = false;
    avail = await provider.checkAvailability();
    expect(avail.reason, 'no_hardware');
    expect(
      avail.description,
      'i18n:biometrics.error.noHardware:No biometric hardware',
    );

    auth.hardware = true;
    auth.checkError = Exception('Permission denied by policy');
    avail = await provider.checkAvailability();
    expect(avail.reason, 'permission_denied');
    expect(
      avail.description,
      'i18n:biometrics.error.permissionDenied:Permission denied',
    );

    auth.checkError = Exception('Sensor offline');
    avail = await provider.checkAvailability();
    expect(avail.reason, 'not_available');
    expect(
      avail.description,
      'i18n:biometrics.error.notAvailable:Biometrics not available',
    );
    auth.checkError = null;

    // isDeviceSecure catches errors cleanly
    auth.throwOnSupported = true;
    expect(await provider.isDeviceSecure(), isFalse);
    auth.throwOnSupported = false;
    expect(await provider.isDeviceSecure(), isTrue);

    // BiometricAuthOptions forwarding & maxAttempts retries
    auth.results.addAll([false, true]);
    final result = await provider.authenticateWithOptions(
      const BiometricAuthOptions(
        reason: 'Unlock vault',
        title: 'Vault',
        subtitle: 'Verify identity',
        allowDeviceCredential: true,
        cancelTitle: 'Cancel',
        fallbackTitle: 'Use PIN',
        maxAttempts: 3,
      ),
    );
    expect(result.success, isTrue);
    expect(auth.calls, hasLength(2));
    expect(auth.calls.first.biometricOnly, isFalse);
    expect(capturedOptions!.title, 'Vault');
    expect(capturedOptions!.subtitle, 'Verify identity');
    expect(capturedOptions!.cancelTitle, 'Cancel');
    expect(capturedOptions!.fallbackTitle, 'Use PIN');
    expect(capturedOptions!.maxAttempts, 3);

    // Exhausted maxAttempts returns failure
    auth.results.addAll([false, false]);
    final exhausted = await provider.authenticate('Retry', maxAttempts: 2);
    expect(exhausted.success, isFalse);
    expect(exhausted.errorCode, 'unknown');

    // Validation errors
    await expectLater(provider.authenticate('   '), throwsArgumentError);
    await expectLater(
      provider.authenticate('Confirm', maxAttempts: 0),
      throwsArgumentError,
    );

    // Exception mappings including permission_denied and all LocalAuthExceptionCodes
    final mappings = <Object, String>{
      const LocalAuthException(
        code: LocalAuthExceptionCode.userRequestedFallback,
      ): 'user_fallback',
      const LocalAuthException(code: LocalAuthExceptionCode.timeout):
          'system_cancel',
      const LocalAuthException(code: LocalAuthExceptionCode.temporaryLockout):
          'lockout',
      const LocalAuthException(code: LocalAuthExceptionCode.noCredentialsSet):
          'biometric_not_enrolled',
      const LocalAuthException(
        code: LocalAuthExceptionCode.noBiometricHardware,
      ): 'biometric_not_available',
      const LocalAuthException(
        code: LocalAuthExceptionCode.biometricHardwareTemporarilyUnavailable,
      ): 'biometric_not_available',
      const LocalAuthException(
        code: LocalAuthExceptionCode.unknownError,
        description: 'NotAllowedError: biometric permission denied',
      ): 'permission_denied',
      const LocalAuthException(
        code: LocalAuthExceptionCode.deviceError,
        description: 'hardware fault',
      ): 'unknown',
      Exception('NotAllowedError: blocked'): 'permission_denied',
      Exception('User cancelled prompt'): 'user_cancel',
      Exception('Unexpected failure'): 'unknown',
    };
    for (final entry in mappings.entries) {
      auth.results.add(entry.key);
      final res = await provider.authenticate('Verify');
      expect(res.success, isFalse);
      expect(res.errorCode, entry.value, reason: 'for ${entry.key}');
    }
  });

  test('WebAuthnBiometrics checks availability, detects platform UA, and maps credential errors', () async {
    var supported = true;
    var platformAvailable = true;
    Object? availError;
    var ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
    Object? nextCred = {'id': 'cred-1'};
    Object? credError;
    WebAuthnCredentialRequest? lastRequest;

    final webauthn = WebAuthnBiometrics(
      isSupported: () => supported,
      isPlatformAuthenticatorAvailable: () async {
        if (availError != null) throw availError;
        return platformAvailable;
      },
      getCredential: (req) async {
        lastRequest = req;
        if (credError != null) throw credError;
        return nextCred;
      },
      userAgent: () => ua,
      hostname: () => 'app.molecule.dev',
      randomBytes: (len) =>
          Uint8List.fromList(List<int>.generate(len, (i) => i)),
    );

    // Mac Touch ID
    var avail = await webauthn.checkAvailability();
    expect(avail.available, isTrue);
    expect(avail.biometricType, 'fingerprint');
    expect(avail.description, 'Touch ID');
    expect(avail.hasEnrolled, isTrue);
    expect(await webauthn.getBiometricType(), 'fingerprint');
    expect(await webauthn.isDeviceSecure(), isTrue);

    // iPhone Face ID
    ua = 'Mozilla/5.0 (iPhone X; CPU iPhone OS 16_0 like Mac OS X)';
    avail = await webauthn.checkAvailability();
    expect(avail.biometricType, 'face');
    expect(avail.description, 'Face ID');

    // Older iPhone Touch ID
    ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X)';
    avail = await webauthn.checkAvailability();
    expect(avail.biometricType, 'fingerprint');
    expect(avail.description, 'Touch ID');

    // Windows Hello
    ua = 'Mozilla/5.0 (Windows NT 10.0; Windows Hello)';
    avail = await webauthn.checkAvailability();
    expect(avail.biometricType, 'face');
    expect(avail.description, 'Windows Hello');

    // Generic Linux / Android fingerprint
    ua = 'Mozilla/5.0 (Linux; Android 14)';
    avail = await webauthn.checkAvailability();
    expect(avail.biometricType, 'fingerprint');
    expect(avail.description, 'Fingerprint');

    // Platform authenticator unavailable
    platformAvailable = false;
    avail = await webauthn.checkAvailability();
    expect(avail.available, isFalse);
    expect(avail.biometricType, 'none');
    expect(avail.reason, 'no_hardware');
    expect(await webauthn.isDeviceSecure(), isFalse);
    platformAvailable = true;

    // Availability check error
    availError = Exception('Check boom');
    avail = await webauthn.checkAvailability();
    expect(avail.available, isFalse);
    expect(avail.reason, 'not_available');
    expect(await webauthn.isDeviceSecure(), isFalse);
    availError = null;

    // Successful authentication
    var res = await webauthn.authenticate('Sign in');
    expect(res.success, isTrue);
    expect(lastRequest!.challenge, hasLength(32));
    expect(lastRequest!.rpId, 'app.molecule.dev');
    expect(lastRequest!.userVerification, 'required');
    expect(lastRequest!.timeoutMs, 60000);

    // Null credential
    nextCred = null;
    res = await webauthn.authenticate('Sign in');
    expect(res.success, isFalse);
    expect(res.errorCode, 'unknown');
    expect(res.errorMessage, 'No credential returned');

    // Cancel / abort / NotAllowedError / unknown
    credError = Exception('User cancelled');
    expect((await webauthn.authenticate('Sign in')).errorCode, 'user_cancel');

    credError = Exception('AbortError: aborted by user');
    expect((await webauthn.authenticate('Sign in')).errorCode, 'user_cancel');

    credError = Exception('NotAllowedError: operation not allowed');
    expect(
      (await webauthn.authenticate('Sign in')).errorCode,
      'permission_denied',
    );

    credError = Exception('Some unknown failure');
    res = await webauthn.authenticate('Sign in');
    expect(res.errorCode, 'unknown');
    expect(res.errorMessage, 'Some unknown failure');
    credError = null;

    // WebAuthn unsupported
    supported = false;
    avail = await webauthn.checkAvailability();
    expect(avail.available, isFalse);
    expect(avail.reason, 'no_hardware');
    expect(await webauthn.isDeviceSecure(), isFalse);
    res = await webauthn.authenticate('Sign in');
    expect(res.success, isFalse);
    expect(res.errorCode, 'biometric_not_available');
  });
}
