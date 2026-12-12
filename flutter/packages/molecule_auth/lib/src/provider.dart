import 'package:molecule_core/molecule_core.dart';

import 'contracts.dart';
import 'models.dart';

const authBond = Bond<AuthProvider>('auth');

/// Application-facing account and session contract.
abstract interface class AuthProvider implements SessionProvider<User> {
  Future<void> register({
    required String username,
    required String email,
    required String password,
    String? name,
  });
  Future<void> updateProfile({
    String? name,
    String? email,
    String? username,
    String? currentPassword,
    String? bio,
    String? avatar,
  });
  Future<Map<String, dynamic>> setupTwoFactor();
  Future<void> setTwoFactor({required bool enabled, required String token});
  Future<void> deleteAccount();
}

/// Registers [client] as the active application auth bond.
void setAuthClient(AuthProvider client) => bond(authBond, client);

/// Returns the bonded [AuthProvider], throwing [StateError] when none is set.
AuthProvider getAuthClient() => getProvider(authBond);

/// Returns `true` when an [AuthProvider] is currently bonded.
bool hasAuthClient() => isBonded(authBond);

/// Whether the bonded auth client holds an authenticated user session.
bool isAuthenticated() => getAuthClient().isAuthenticated;

/// Returns the bonded auth client's current user profile, or `null`.
User? getUser() => getAuthClient().user;

/// Signs in through the bonded auth client.
Future<bool> login({
  required String identifier,
  required String password,
  String? twoFactorToken,
  bool? remember,
}) => getAuthClient().login(
  identifier: identifier,
  password: password,
  twoFactorToken: twoFactorToken,
  remember: remember,
);

/// Signs out through the bonded auth client.
Future<void> logout() => getAuthClient().logout();

/// Registers a new account through the bonded auth client.
Future<void> register({
  required String username,
  required String email,
  required String password,
  String? name,
}) => getAuthClient().register(
  username: username,
  email: email,
  password: password,
  name: name,
);
