import 'package:molecule_core/molecule_core.dart';

/// Back this with platform secure storage. A null write removes the credential.
abstract interface class TokenStore {
  Future<String?> read();
  Future<void> write(String? token);
}

/// Secondary authentication challenge returned before a session is established.
final class AuthChallenge {
  const AuthChallenge({this.twoFactorRequired = true, this.data = const {}});

  final bool twoFactorRequired;
  final Map<String, Object?> data;
}

/// Outcome of a sign-in, registration, or session refresh request.
final class AuthResult<P extends Object> {
  const AuthResult({
    this.user,
    this.accessToken,
    this.refreshToken,
    this.expiresAt,
    this.challenge,
  });

  final P? user;
  final String? accessToken;
  final String? refreshToken;
  final DateTime? expiresAt;
  final AuthChallenge? challenge;

  bool get twoFactorRequired => challenge?.twoFactorRequired == true;
  bool get authenticated => user != null && !twoFactorRequired;
}

/// A server-provided translation key and optional fallback.
final class AuthException implements RequestFailure {
  const AuthException(
    this.key, {
    this.statusCode = 0,
    this.message,
    this.data,
    this.aborted = false,
    this.url,
    this.method,
  });

  final String key;
  @override
  final bool aborted;
  @override
  final int statusCode;
  @override
  final String? message;

  /// Parsed server error body with credential fields and URL tokens redacted.
  final Map<String, Object?>? data;

  /// Alias for [data] matching upstream `AuthError.body`.
  Map<String, Object?>? get body => data;

  /// Credential-redacted request URL when available.
  final String? url;

  /// Request HTTP method when available.
  final String? method;

  @override
  String toString() => 'AuthException($statusCode, $key)';
}

/// Profile returned by the users API, preserving application-specific fields.
final class User {
  User._(this.id, this.fields);

  factory User.fromJson(Map<String, dynamic> profile) {
    final id = profile['id'];
    if (id is! String || id.isEmpty || id == '.' || id == '..') {
      throw const AuthException('auth.error.invalidResponse');
    }
    return User._(id, Map.unmodifiable(profile));
  }

  final String id;
  final Map<String, dynamic> fields;

  String? get name => fields['name'] as String?;
  String? get email => fields['email'] as String?;
  String? get username => fields['username'] as String?;
  String? get oauthServer => fields['oauthServer'] as String?;
  bool get twoFactorEnabled => fields['twoFactorEnabled'] == true;
}
