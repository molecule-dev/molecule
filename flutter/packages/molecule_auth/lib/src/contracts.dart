import 'package:flutter/foundation.dart';

typedef AuthJson = Map<String, dynamic>;

enum AuthStatus { loading, authenticated, unauthenticated, unavailable }

enum AuthEventType { login, register, logout, refresh, error }

enum AuthWrite { patch, put, post }

enum CookieRestore { hint, always }

abstract interface class SignOutMarker {
  bool get signedOut;
  set signedOut(bool value);
}

class MemorySignOutMarker implements SignOutMarker {
  @override
  bool signedOut = false;
}

enum CredentialMode { cookie, token }

final class AuthState<P extends Object> {
  const AuthState({
    required this.status,
    this.user,
    this.loading = false,
    this.error,
  });
  final AuthStatus status;
  final P? user;
  final bool loading;
  final String? error;
  bool get initialized => status != AuthStatus.loading;
  bool get authenticated => user != null;
}

final class AuthEvent<P extends Object> {
  const AuthEvent(this.type, {this.user, this.error});
  final AuthEventType type;
  final P? user;
  final String? error;
}

final class AuthSession<P extends Object> {
  const AuthSession(
    this.user, {
    this.accessToken,
    this.refreshToken,
    this.expiresAt,
  });
  final P user;
  final String? accessToken;
  final String? refreshToken;
  final DateTime? expiresAt;
}

/// Custom routing, encoding and decoding for applications whose API differs
/// from the standard users resource. Profiles need no particular field names.
final class AuthAdapter<P extends Object, R extends Object, U extends Object> {
  const AuthAdapter({
    required this.identity,
    required this.readProfile,
    required this.registration,
    required this.update,
    required this.merge,
    this.readSession,
    this.isChallenge,
    this.oauthProviders,
    this.requestBody,
    this.profileBody,
    this.requestEnvelope,
    this.loginEndpoint = 'auth/login',
    this.registerEndpoint = 'auth/register',
    this.currentUserEndpoint = 'users/me',
    this.profileEndpoint,
    this.profileMethod = AuthWrite.patch,
    this.passwordEndpoint,
    this.passwordMethod = AuthWrite.post,
    this.forgotPasswordEndpoint = 'auth/password/reset',
    this.resetPasswordEndpoint = 'auth/password/reset/confirm',
    this.logoutEndpoint = 'users/logout',
    this.refreshEndpoint = 'auth/refresh',
    this.oauthEndpoint = 'users/log-in/oauth',
    this.oauthAuthorizeEndpoint = 'users/oauth',
    this.scheme = 'Bearer',
    this.rejectionStatuses = const {},
    this.autoRefresh = true,
    this.refreshBuffer = const Duration(minutes: 1),
  });
  final String Function(P user) identity;
  final P Function(AuthJson response) readProfile;
  final AuthSession<P> Function(AuthJson response)? readSession;
  final bool Function(AuthJson response)? isChallenge;
  final Set<String>? oauthProviders;
  final AuthJson Function(R registration) registration;
  final AuthJson Function(U update) update;
  final P Function(P user, U patch, AuthJson response) merge;
  final Object Function(AuthEventType operation, AuthJson values)? requestBody;
  final Object Function(AuthJson values)? profileBody;
  final String? requestEnvelope;
  final String loginEndpoint,
      registerEndpoint,
      currentUserEndpoint,
      forgotPasswordEndpoint,
      resetPasswordEndpoint,
      oauthEndpoint,
      oauthAuthorizeEndpoint;
  final String? logoutEndpoint, refreshEndpoint;
  final String Function(P user)? profileEndpoint, passwordEndpoint;
  final AuthWrite profileMethod, passwordMethod;
  final String scheme;
  final Set<int> rejectionStatuses;
  final bool autoRefresh;
  final Duration refreshBuffer;

  Object body(AuthJson values, {AuthEventType? operation}) {
    if (operation != null && requestBody != null)
      return requestBody!(operation, values);
    if (operation == null && profileBody != null) return profileBody!(values);
    final envelope = requestEnvelope;
    return envelope == null ? values : {envelope: values};
  }
}

abstract interface class SessionProvider<P extends Object>
    implements Listenable {
  P? get user;
  int get sessionRevision;
  bool get isAuthenticated;
  String? get accessToken;
  String? get refreshToken;
  ValueListenable<AuthState<P>> get state;
  Stream<AuthEvent<P>> get events;

  Future<void> initialize();
  Future<void> restore();
  Future<void> refresh();
  Future<void> setSession(AuthSession<P> session);
  Future<void> setUser(P? profile);
  Future<void> setAccessToken(String? token);
  Future<bool> login({
    required String identifier,
    required String password,
    String? twoFactorToken,
    bool? remember,
  });
  Uri oauthUri(String provider, {String redirectTo = '/'});
  Future<void> loginOAuth({
    required String provider,
    required String code,
    required String state,
    String? codeVerifier,
  });
  Future<void> forgotPassword(String email);
  Future<void> resetPassword({required String token, required String password});
  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  });
  Future<void> logout();
  void dispose();
}

abstract interface class TypedAuthProvider<
  P extends Object,
  R extends Object,
  U extends Object
>
    implements SessionProvider<P> {
  Future<void> registerAccount(R registration);
  Future<void> saveProfile(U patch);
}
