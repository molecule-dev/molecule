import 'package:molecule_core/molecule_core.dart';

/// Back this with platform secure storage. A null write removes the credential.
abstract interface class TokenStore {
  Future<String?> read();
  Future<void> write(String? token);
}

/// A server-provided translation key and optional fallback.
final class AuthException implements RequestFailure {
  const AuthException(this.key, {this.statusCode = 0, this.message});

  final String key;
  @override
  bool get aborted => false;
  @override
  final int statusCode;
  @override
  final String? message;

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
