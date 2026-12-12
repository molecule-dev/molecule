import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

import 'models.dart';

const authBond = Bond<AuthProvider>('auth');

/// Application-facing account and session contract.
abstract interface class AuthProvider implements Listenable {
  User? get user;
  int get sessionRevision;
  bool get isAuthenticated;
  String? get accessToken;

  Future<void> initialize();
  Future<void> restore();
  Future<void> register({
    required String username,
    required String email,
    required String password,
    String? name,
  });
  Future<bool> login({
    required String identifier,
    required String password,
    String? twoFactorToken,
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
  Future<void> updateProfile({
    String? name,
    String? email,
    String? username,
    String? currentPassword,
    String? bio,
    String? avatar,
  });
  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  });
  Future<Map<String, dynamic>> setupTwoFactor();
  Future<void> setTwoFactor({required bool enabled, required String token});
  Future<void> deleteAccount();
  Future<void> logout();
  void dispose();
}
