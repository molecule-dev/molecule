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
