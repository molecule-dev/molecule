import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

import 'forms.dart';
import 'presentation.dart';
import 'state.dart';
import 'storage.dart';

/// Install only missing providers so application-specific selections survive.
void setupAllDefaultBonds() {
  if (!isBonded(stateBond)) bond(stateBond, simpleProvider);
  if (!hasFont(FontRole.sans)) setFont(fontCatalog['arimo']!);
  if (!isBonded(routingBond)) bond(routingBond, const GoRouterProvider());
  if (!isBonded(storageBond)) bond(storageBond, PreferencesStorage());
  if (!isBonded(themeBond)) bond(themeBond, const MaterialThemeProvider());
  if (!isBonded(iconSetBond)) bond(iconSetBond, moleculeIcons);
  if (!isBonded(i18nBond)) bond(i18nBond, translations);
  if (!isBonded(formsBond)) bond(formsBond, const ReactiveFormsProvider());
}

/// Keeps the bearer resolver scoped to the matching authentication instance.
/// On web both clients use credentialed requests and the API's HttpOnly cookie.
class DefaultSession {
  DefaultSession._(this.auth, this.client);
  final AuthClient auth;
  final HttpClient client;
  bool _closed = false;
  factory DefaultSession({
    required Uri apiBase,
    TokenStore? tokenStore,
    http.Client? authTransport,
    http.Client? transport,
  }) {
    final auth = AuthClient(
      apiBase: apiBase,
      httpClient: authTransport,
      tokenStore: kIsWeb ? null : tokenStore ?? SecureTokenStore(),
    );
    try {
      return DefaultSession._(
        auth,
        HttpClient(
          baseUrl: apiBase,
          transport: transport,
          withCredentials: kIsWeb,
          tokenResolver: () => auth.accessToken,
          authGate: auth.whenRestored,
        ),
      );
    } catch (_) {
      auth.dispose();
      rethrow;
    }
  }
  void install() {
    if (_closed) throw StateError('Session closed');
    if (isBonded(authBond) || isBonded(httpBond))
      throw StateError('Existing account or HTTP provider');
    bond(authBond, auth);
    bond(httpBond, client);
  }

  void dispose() {
    if (_closed) return;
    _closed = true;
    if (identical(get(authBond), auth)) unbond(authBond);
    if (identical(get(httpBond), client)) unbond(httpBond);
    client.close();
    auth.dispose();
  }
}

/// Setup errors prevent mounting. Restoration errors are reported separately
/// while the app remains available for a new sign-in.
Future<void> bootstrapApp({
  required Widget app,
  required FutureOr<void> Function() setupProviders,
  required Future<void> Function() initialize,
  required void Function(Object, StackTrace) onRestoreError,
  VoidCallback? registerPwa,
  ValueChanged<Widget> mount = runApp,
}) async {
  WidgetsFlutterBinding.ensureInitialized();
  await setupProviders();
  unawaited(Future<void>.sync(initialize).catchError(onRestoreError));
  mount(app);
  registerPwa?.call();
}
