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

/// Wires the default simple state provider to [stateBond].
void setupAppStateSimple() => bond(stateBond, simpleProvider);

/// Wires the bundled Arimo sans font to [FontRole.sans].
void setupAppFontsArimo() => setFont(fontCatalog['arimo']!);

/// Wires the Molecule icon set to [iconSetBond].
void setupAppIconsMolecule() => bond(iconSetBond, moleculeIcons);

/// Wires the default persistent key-value storage provider to [storageBond].
void setupAppStorageLocalstorage([StorageProvider? provider]) =>
    bond(storageBond, provider ?? PreferencesStorage());

/// Wires the default Tailwind class merger (`tailwindClassMerger`) to styling.
Styling<Object> setupAppStylingTailwind([Styling<Object>? styling]) =>
    registerTailwindClassMerger(styling ?? tailwindStyling);

/// Wires the default light/dark Material theme provider to [themeBond].
void setupAppThemeCssVariables([ThemeProvider? provider]) =>
    bond(themeBond, provider ?? const MaterialThemeProvider());

/// Wires the default UI ClassMap to `uiClassMapBond`.
void setupAppUiTailwind([UiStyleMap? classMap]) =>
    setClassMap(classMap ?? createEchoClassMap());

/// Wires the default Flutter GoRouter provider to [routingBond].
void setupAppRouting([RoutingProvider? provider]) =>
    bond(routingBond, provider ?? const GoRouterProvider());

/// Install only missing providers so application-specific selections survive.
void setupAllDefaultBonds() {
  if (!isBonded(stateBond)) setupAppStateSimple();
  if (!hasFont(FontRole.sans)) setupAppFontsArimo();
  if (!isBonded(routingBond)) setupAppRouting();
  if (!isBonded(storageBond)) setupAppStorageLocalstorage();
  if (!isBonded(themeBond)) setupAppThemeCssVariables();
  if (!isBonded(iconSetBond)) setupAppIconsMolecule();
  if (!isBonded(i18nBond)) bond(i18nBond, translations);
  if (!isBonded(formsBond)) bond(formsBond, const ReactiveFormsProvider());
  if (!hasClassMap()) setupAppUiTailwind();
  setupAppStylingTailwind();
}

/// Builds a default HTTP client and a setup closure that bonds it into [httpBond].
({HttpClient httpClient, VoidCallback setupHttpDefault})
createDefaultHttpClient(
  Uri baseUrl, {
  http.Client? transport,
  bool withCredentials = false,
  String authScheme = 'Bearer',
}) {
  final httpClient = HttpClient(
    baseUrl: baseUrl,
    transport: transport,
    withCredentials: withCredentials,
    authScheme: authScheme,
  );
  return (
    httpClient: httpClient,
    setupHttpDefault: () => setHttpClient(httpClient),
  );
}

/// Builds a default HTTP client with an auth bearer interceptor and optional
/// leading `/api/` prefix stripping (matching `createDefaultHttpClientWithAuthBearer`).
({HttpClient httpClient, VoidCallback setupHttpDefault})
createDefaultHttpClientWithAuthBearer({
  required Uri baseUrl,
  required String? Function() getToken,
  bool withCredentials = false,
  bool stripApiPrefix = false,
  String authScheme = 'Bearer',
  http.Client? transport,
}) {
  final httpClient = HttpClient(
    baseUrl: baseUrl,
    transport: transport,
    withCredentials: withCredentials,
    authScheme: authScheme,
  );
  httpClient.addRequestInterceptor((config) {
    var path = config.path;
    if (stripApiPrefix && path.startsWith('/api/')) {
      path = path.substring('/api'.length);
    }
    final token = getToken();
    final headers = <String, String>{
      ...config.headers,
      if (token != null && token.isNotEmpty)
        'Authorization': '$authScheme $token',
    };
    return config.copyWith(path: path, headers: headers);
  });
  return (
    httpClient: httpClient,
    setupHttpDefault: () => setHttpClient(httpClient),
  );
}

/// Builds an [AuthClient] and a setup closure that bonds it into [authBond].
({AuthClient authClient, VoidCallback setupAuthDefault})
createDefaultAuthClient({
  required Uri apiBase,
  TokenStore? tokenStore,
  http.Client? transport,
}) {
  final authClient = AuthClient(
    apiBase: apiBase,
    httpClient: transport,
    tokenStore: kIsWeb ? null : tokenStore ?? SecureTokenStore(),
  );
  return (
    authClient: authClient,
    setupAuthDefault: () => setAuthClient(authClient),
  );
}

/// Builds an [AuthClient] whose setup registers live `setAuthTokenSource` and
/// `setAuthGate` on `@molecule/app-http` so any client bonded before or after
/// reads the current token and waits for session restoration.
({AuthClient authClient, VoidCallback setupAuthDefault})
createDefaultAuthClientWithHttpSync({
  required Uri apiBase,
  TokenStore? tokenStore,
  http.Client? transport,
}) {
  final authClient = AuthClient(
    apiBase: apiBase,
    httpClient: transport,
    tokenStore: kIsWeb ? null : tokenStore ?? SecureTokenStore(),
  );
  return (
    authClient: authClient,
    setupAuthDefault: () {
      setAuthClient(authClient);
      setAuthGate(() => authClient.whenRestored());
      setAuthTokenSource(() => authClient.accessToken);
    },
  );
}

/// Builds an [AuthClient] and wires both a default credentialed [HttpClient]
/// and live `setAuthTokenSource` + `setAuthGate` synchronization.
({AuthClient authClient, VoidCallback setupAuthDefault})
createDefaultAuthClientWithFetchClient({
  required Uri apiBase,
  Uri? httpBaseUrl,
  bool withCredentials = true,
  TokenStore? tokenStore,
  http.Client? authTransport,
  http.Client? httpTransport,
  String authScheme = 'Bearer',
}) {
  final authClient = AuthClient(
    apiBase: apiBase,
    httpClient: authTransport,
    tokenStore: kIsWeb ? null : tokenStore ?? SecureTokenStore(),
  );
  return (
    authClient: authClient,
    setupAuthDefault: () {
      final httpClient = HttpClient(
        baseUrl: httpBaseUrl ?? apiBase,
        transport: httpTransport,
        withCredentials: withCredentials,
        authScheme: authScheme,
      );
      setAuthTokenSource(() => authClient.accessToken);
      setHttpClient(httpClient);
      setAuthClient(authClient);
      setAuthGate(() => authClient.whenRestored());
    },
  );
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
