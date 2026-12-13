import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/web_biometrics.dart';
import 'package:web/web.dart' as web;

JSObject _makeDomError(String name, String message) {
  final err = JSObject();
  err['name'] = name.toJS;
  err['message'] = message.toJS;
  return err;
}

void main() {
  test('Browser WebBiometrics probes real Chromium PublicKeyCredential and authenticates over navigator.credentials', () async {
    // 1. Real Chromium PublicKeyCredential availability probe
    final real = WebBiometrics();
    final realAvailability = await real.checkAvailability();
    expect(realAvailability.biometricType, isNotEmpty);
    expect(realAvailability.description, isNotEmpty);
    final realSecure = await real.isDeviceSecure();
    expect(realSecure, equals(realAvailability.available));
    expect(
      await real.getBiometricType(),
      equals(realAvailability.biometricType),
    );

    // 2. Real JS PublicKeyCredential + navigator.credentials.get interop + real crypto.getRandomValues
    var capturedRpId = '';
    var capturedUv = '';
    var capturedTimeout = 0;
    var capturedChallengeLen = 0;
    var platformReady = true;
    JSAny? nextResult = JSObject();
    Object? nextError;

    final pkc = JSObject();
    pkc['isUserVerifyingPlatformAuthenticatorAvailable'] =
        (() => Future<JSBoolean>.value(platformReady.toJS).toJS).toJS;

    final creds = JSObject();
    creds['get'] = ((JSObject options) {
      final pk = options['publicKey'] as JSObject;
      capturedRpId = (pk['rpId'] as JSString).toDart;
      capturedUv = (pk['userVerification'] as JSString).toDart;
      capturedTimeout = (pk['timeout'] as JSNumber).toDartInt;
      capturedChallengeLen = (pk['challenge'] as JSUint8Array).toDart.length;
      if (nextError != null) {
        return Future<JSAny?>.error(nextError).toJS;
      }
      return Future<JSAny?>.value(nextResult).toJS;
    }).toJS;

    final browser = WebBiometrics(
      publicKeyCredential: pkc,
      credentials: creds,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    );

    final avail = await browser.checkAvailability();
    expect(avail.available, isTrue);
    expect(avail.biometricType, 'fingerprint');
    expect(avail.description, 'Touch ID');
    expect(await browser.isDeviceSecure(), isTrue);

    final ok = await browser.authenticate('Verify identity');
    expect(ok.success, isTrue);
    expect(capturedRpId, web.window.location.hostname);
    expect(capturedUv, 'required');
    expect(capturedTimeout, 60000);
    expect(capturedChallengeLen, 32);

    // Null credential
    nextResult = null;
    final missing = await browser.authenticate('Verify identity');
    expect(missing.success, isFalse);
    expect(missing.errorCode, 'unknown');

    // AbortError -> user_cancel
    nextError = _makeDomError('AbortError', 'The operation was aborted');
    final cancelled = await browser.authenticate('Verify identity');
    expect(cancelled.success, isFalse);
    expect(cancelled.errorCode, 'user_cancel');

    // NotAllowedError -> permission_denied
    nextError = _makeDomError('NotAllowedError', 'Request denied');
    final denied = await browser.authenticate('Verify identity');
    expect(denied.success, isFalse);
    expect(denied.errorCode, 'permission_denied');

    // Unsupported mode
    final unsupported = WebBiometrics(supported: false);
    expect((await unsupported.checkAvailability()).reason, 'no_hardware');
    expect(
      (await unsupported.authenticate('Verify')).errorCode,
      'biometric_not_available',
    );
    expect(await unsupported.isDeviceSecure(), isFalse);
  });
}
