import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:web/web.dart' as web;

import 'src/biometrics.dart';

/// Browser WebAuthn biometrics provider backed by `PublicKeyCredential` and
/// `navigator.credentials.get`.
class WebBiometrics extends WebAuthnBiometrics {
  WebBiometrics({
    JSObject? publicKeyCredential,
    JSObject? credentials,
    bool? supported,
    String? userAgent,
    String? hostname,
    Uint8List Function(int length)? randomBytes,
    super.translate,
  }) : super(
         isSupported: () =>
             supported ??
             (publicKeyCredential != null ||
                 globalContext.has('PublicKeyCredential')),
         isPlatformAuthenticatorAvailable: () async {
           final pkc =
               publicKeyCredential ??
               (globalContext['PublicKeyCredential'] as JSObject?);
           if (pkc == null ||
               !pkc.has('isUserVerifyingPlatformAuthenticatorAvailable')) {
             return false;
           }
           final promise = pkc.callMethod(
             'isUserVerifyingPlatformAuthenticatorAvailable'.toJS,
           ) as JSPromise<JSBoolean>;
           return (await promise.toDart).toDart;
         },
         getCredential: (request) async {
           final creds =
               credentials ??
               (web.window.navigator.has('credentials')
                   ? web.window.navigator['credentials'] as JSObject?
                   : null);
           if (creds == null || !creds.has('get')) {
             throw UnsupportedError('navigator.credentials.get unavailable');
           }
           final publicKey = JSObject();
           publicKey['challenge'] = request.challenge.toJS;
           publicKey['rpId'] = request.rpId.toJS;
           publicKey['userVerification'] = request.userVerification.toJS;
           publicKey['timeout'] = request.timeoutMs.toJS;
           publicKey['allowCredentials'] = <JSAny>[].toJS;
           final options = JSObject();
           options['publicKey'] = publicKey;
           try {
             final promise =
                 creds.callMethod('get'.toJS, options) as JSPromise<JSAny?>;
             return await promise.toDart;
           } catch (e) {
             throw _normalizeJsError(e);
           }
         },
         userAgent: () => userAgent ?? web.window.navigator.userAgent,
         hostname: () => hostname ?? web.window.location.hostname,
         randomBytes: randomBytes ?? _browserRandomBytes,
       );

  static Uint8List _browserRandomBytes(int length) {
    final buffer = JSUint8Array.withLength(length);
    web.window.crypto.getRandomValues(buffer);
    return buffer.toDart;
  }

  static Exception _normalizeJsError(Object error) {
    if (error is JSObject) {
      final name = (error['name'] as JSString?)?.toDart;
      final message = (error['message'] as JSString?)?.toDart;
      if (name != null &&
          name.isNotEmpty &&
          message != null &&
          message.isNotEmpty) {
        return Exception('$name: $message');
      }
      if (message != null && message.isNotEmpty) return Exception(message);
      if (name != null && name.isNotEmpty) return Exception(name);
    }
    return Exception(error.toString());
  }
}
