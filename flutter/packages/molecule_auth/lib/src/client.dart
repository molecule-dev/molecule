import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'contracts.dart';
import 'models.dart';
import 'native.dart' if (dart.library.js_interop) 'browser.dart' as platform;
import 'provider.dart';
import 'token.dart';
import 'transport.dart';

/// The same session engine serves custom API profiles and the users resource.
class TypedAuthClient<P extends Object, R extends Object, U extends Object>
    extends ChangeNotifier
    implements TypedAuthProvider<P, R, U> {
  TypedAuthClient({
    required this.adapter,
    this.onEnvelopeMismatch,
    Uri? apiBase,
    http.Client? httpClient,
    TokenStore? tokenStore,
    TokenStore? refreshStore,
    CredentialMode? mode,
    this.timeout = const Duration(seconds: 30),
    bool Function()? hasSessionHint,
    this.cookieRestore = CookieRestore.hint,
    this.shouldRestoreUser,
    String storagePrefix = 'molecule:auth:',
    SignOutMarker? signOutMarker,
  }) : _transport = AuthTransport(
         apiBase ?? Uri.base.resolve('/api/'),
         httpClient,
         adapter.scheme,
         timeout,
       ),
       _mode = mode ?? (kIsWeb ? CredentialMode.cookie : CredentialMode.token),
       _store = kIsWeb ? null : tokenStore,
       _refreshStore = kIsWeb ? null : refreshStore,
       _marker = signOutMarker ?? platform.signOutMarker(storagePrefix),
       _hasSessionHint = hasSessionHint ?? platform.hasSessionHint {
    if (adapter.requestEnvelope?.trim().isEmpty == true)
      throw ArgumentError('Empty request envelope name');
    if (adapter.rejectionStatuses.any((s) => s < 400 || s >= 500))
      throw RangeError('Expected HTTP 4xx rejection statuses.');
    if (adapter.refreshBuffer.isNegative)
      throw ArgumentError('Negative refresh buffer.');
    if (_store != null && identical(_store, _refreshStore))
      throw ArgumentError('Use separate secure keys for each token.');
  }

  final AuthAdapter<P, R, U> adapter;
  final void Function(AuthEventType operation, int status, List<String> fields)?
  onEnvelopeMismatch;
  final _reported = <AuthEventType>{};
  final Duration timeout;
  final AuthTransport _transport;
  final TokenStore? _store, _refreshStore;
  final CredentialMode _mode;
  final bool Function() _hasSessionHint;
  final SignOutMarker _marker;
  final CookieRestore cookieRestore;
  final bool Function(P)? shouldRestoreUser;
  bool _cookieCandidate = false;
  Future<void>? _restoring;

  Future<void> whenRestored() => _restoring ?? Future.value();
  Future<void> validateSession() => restore();
  VoidCallback onAuthChange(ValueChanged<AuthState<P>> callback) =>
      subscribe(callback);
  VoidCallback addEventListener(ValueChanged<AuthEvent<P>> callback) {
    final subscription = events.listen(callback);
    return () => unawaited(subscription.cancel());
  }

  VoidCallback subscribe(ValueChanged<AuthState<P>> callback) {
    void notify() => callback(_state.value);
    _state.addListener(notify);
    return () => _state.removeListener(notify);
  }

  final _events = StreamController<AuthEvent<P>>.broadcast();
  final _state = ValueNotifier<AuthState<P>>(
    AuthState(status: AuthStatus.loading, loading: true),
  );
  P? _user, _pendingUser;
  String? _token, _refreshToken, _pendingToken;
  int _session = 0;
  bool _closed = false;
  Future<void> _tail = Future.value();
  Future<void>? _initialization, _refreshing;
  Timer? _timer;
  bool get _tokens => _mode == CredentialMode.token;

  @override
  P? get user => _user;
  @override
  int get sessionRevision => _session;
  @override
  bool get isAuthenticated => _user != null;
  @override
  String? get accessToken => _user == null ? _pendingToken : _token;
  @override
  String? get refreshToken => _refreshToken;
  @override
  ValueListenable<AuthState<P>> get state => _state;
  @override
  Stream<AuthEvent<P>> get events => _events.stream;

  @override
  Future<void> initialize() => _initialization ??= restore();

  @override
  void dispose() {
    _closed = true;
    _timer?.cancel();
    _transport.close();
    _state.dispose();
    unawaited(_events.close());
    super.dispose();
  }

  void _checkOpen() {
    if (_closed) throw StateError('AuthClient is disposed');
  }

  AuthStatus get _resolved =>
      isAuthenticated ? AuthStatus.authenticated : AuthStatus.unauthenticated;

  // Serialize cookie mutations too. A late Set-Cookie can overwrite a newer
  // browser session even if Dart discards the stale response.
  Future<T> _queue<T>(Future<T> Function() action, {bool validating = false}) {
    final result = _tail.then((_) async {
      _checkOpen();
      _state.value = AuthState(
        status: _state.value.status,
        user: _user,
        loading: true,
      );
      try {
        final value = await action();
        if (!_closed) _state.value = AuthState(status: _resolved, user: _user);
        return value;
      } catch (error) {
        if (!_closed) {
          final key = error is AuthException
              ? error.key
              : 'auth.error.requestFailed';
          final rejected =
              error is AuthException && _rejected(error.statusCode);
          _state.value = AuthState(
            status: validating && !rejected
                ? AuthStatus.unavailable
                : _resolved,
            user: _user,
            error: key,
          );
          _events.add(AuthEvent(AuthEventType.error, error: key));
        }
        rethrow;
      }
    });
    // The returned result carries failures. The queue stays usable.
    _tail = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }

  void _publish(P? profile, {AuthEventType? event}) {
    _checkOpen();
    _user = profile;
    _pendingUser = null;
    _pendingToken = null;
    if (event != null) _events.add(AuthEvent(event, user: profile));
    notifyListeners();
  }

  Future<void> _save(
    String? token, {
    String? refresh,
    bool replace = false,
  }) async {
    if (!_tokens) return;
    if (token != null && (!RegExp(r'^\S+$').hasMatch(token) || token.isEmpty))
      throw const AuthException('auth.error.invalidResponse');
    if (replace || refresh != null) {
      await _refreshStore?.write(refresh);
      _refreshToken = refresh;
    }
    await _store?.write(token);
    _token = token;
  }

  Future<void> _clear() async {
    _timer?.cancel();
    _cookieCandidate = false;
    _session++;
    _token = _refreshToken = null;
    _publish(null, event: AuthEventType.logout);
    if (_tokens)
      await Future.wait([
        if (_store != null) _store.write(null),
        if (_refreshStore != null) _refreshStore.write(null),
      ]);
  }

  bool _rejected(int status) =>
      status == 401 ||
      status == 403 ||
      adapter.rejectionStatuses.contains(status);

  Future<AuthJson> _request(
    String method,
    String path, {
    Object? data,
    bool authenticated = false,
    AuthEventType? establish,
  }) async {
    final response = await _transport
        .send(
          method,
          path,
          data: data,
          credential: authenticated ? _token : null,
          allowChallenge: establish == AuthEventType.login,
          isChallenge: adapter.isChallenge,
          onMissingFields: (status, fields) {
            if (establish == null ||
                adapter.requestEnvelope != null ||
                adapter.requestBody != null ||
                path == adapter.oauthEndpoint ||
                !_reported.add(establish))
              return;
            onEnvelopeMismatch?.call(establish, status, fields);
          },
        )
        .onError<AuthException>((error, stack) async {
          if (authenticated && error.statusCode == 401) await _clear();
          Error.throwWithStackTrace(error, stack);
        });
    _checkOpen();
    final body = response.body;
    if (body['twoFactorRequired'] == true) return body;
    if (establish != null) {
      await _adopt(_decode(body, response.token), event: establish);
    } else if (authenticated &&
        response.token != null &&
        path != adapter.logoutEndpoint) {
      await _save(response.token);
      _schedule();
    }
    return body;
  }

  // Some adapters only accept a login envelope. A current-user response
  // can instead be a bare profile, or refresh can return just a new token.
  AuthSession<P>? _tryMap(AuthJson body) {
    try {
      return adapter.readSession?.call(body);
    } catch (_) {
      return null;
    }
  }

  AuthSession<P> _decode(
    AuthJson body,
    String? header, {
    bool renewing = false,
  }) {
    final mapped = renewing ? _tryMap(body) : adapter.readSession?.call(body);
    final expires = body['expiresAt'];
    final profile =
        mapped?.user ??
        (renewing &&
                _user != null &&
                !body.containsKey('user') &&
                !body.containsKey('props')
            ? _user!
            : adapter.readProfile(body));
    return AuthSession(
      profile,
      accessToken:
          header ??
          mapped?.accessToken ??
          (body['accessToken'] is String ? body['accessToken'] : null),
      refreshToken:
          mapped?.refreshToken ??
          (body['refreshToken'] is String ? body['refreshToken'] : null),
      expiresAt:
          mapped?.expiresAt ??
          (expires is int
              ? DateTime.fromMillisecondsSinceEpoch(expires)
              : null),
    );
  }

  Future<void> _adopt(
    AuthSession<P> value, {
    required AuthEventType event,
  }) async {
    _checkOpen();
    final renewing = event == AuthEventType.refresh;
    if (renewing &&
        _user != null &&
        adapter.identity(value.user) != adapter.identity(_user!))
      throw const AuthException('auth.error.profileSessionChanged');
    if (_tokens && value.accessToken == null)
      throw const AuthException('auth.error.invalidResponse');
    await _save(
      value.accessToken,
      refresh: value.refreshToken,
      replace: !renewing,
    );
    if (!_tokens) {
      _marker.signedOut = false;
      _cookieCandidate = true;
    }
    if (!renewing) _session++;
    _publish(value.user, event: event);
    _schedule(value.expiresAt);
  }

  void _schedule([DateTime? expires]) {
    _timer?.cancel();
    if (_closed ||
        !adapter.autoRefresh ||
        !_tokens ||
        _token == null ||
        _refreshToken == null ||
        adapter.refreshEndpoint == null)
      return;
    final expiry = expires ?? tokenExpiration(_token!);
    if (expiry == null) return;
    final left = expiry.difference(DateTime.now());
    final delay = left - adapter.refreshBuffer;
    // A server issuing short-lived tokens must not create a tight refresh loop.
    final wait = delay > Duration.zero
        ? delay
        : left > const Duration(seconds: 2)
        ? left ~/ 2
        : const Duration(seconds: 1);
    _timer = Timer(wait, _autoRefresh);
  }

  Future<void> _autoRefresh() async {
    try {
      await refresh();
    } catch (_) {
      // Errors have already been published to state and events.
      if (!_closed &&
          _state.value.status == AuthStatus.unavailable &&
          _refreshToken != null) {
        _timer = Timer(const Duration(seconds: 30), _autoRefresh);
      }
    }
  }

  Future<void> _validate() async {
    _pendingUser = null;
    _pendingToken = null;
    if (_tokens) {
      _token ??= await _store?.read();
      _refreshToken ??= await _refreshStore?.read();
    }
    if (_tokens &&
        _refreshToken != null &&
        adapter.refreshEndpoint != null &&
        (_token == null ||
            tokenExpiration(_token!) != null && isTokenExpired(_token!))) {
      await _renew();
      return;
    }
    if (_tokens
        ? _token == null
        : _marker.signedOut ||
              !_cookieCandidate &&
                  cookieRestore == CookieRestore.hint &&
                  !_hasSessionHint()) {
      if (isAuthenticated) await _clear();
      return;
    }
    try {
      final response = await _request(
        'GET',
        adapter.currentUserEndpoint,
        authenticated: true,
      );
      final profile = _tryMap(response)?.user ?? adapter.readProfile(response);
      if (!_tokens) {
        if (_marker.signedOut || shouldRestoreUser?.call(profile) == false) {
          _cookieCandidate = false;
          if (isAuthenticated) await _clear();
          return;
        }
        _cookieCandidate = true;
      }
      if (_user == null ||
          adapter.identity(profile) != adapter.identity(_user!))
        _session++;
      _publish(profile);
      _schedule();
    } on AuthException catch (error) {
      if (!_rejected(error.statusCode)) rethrow;
      if (error.statusCode != 401) await _clear();
    }
  }

  @override
  Future<void> restore() {
    final future = _queue(_validate, validating: true);
    late final Future<void> barrier;
    barrier = future.then<void>((_) {}, onError: (Object _) {}).whenComplete(
      () {
        if (identical(_restoring, barrier)) _restoring = null;
      },
    );
    _restoring = barrier;
    return future;
  }

  Future<void> _renew() async {
    final endpoint = adapter.refreshEndpoint;
    if (endpoint == null || _refreshToken == null) {
      await _validate();
      if (_user == null) throw const AuthException('auth.error.noRefreshToken');
      return;
    }
    try {
      final response = await _transport.send(
        'POST',
        endpoint,
        data: {'refreshToken': _refreshToken},
      );
      await _adopt(
        _decode(response.body, response.token, renewing: true),
        event: AuthEventType.refresh,
      );
    } on AuthException catch (error) {
      if (_rejected(error.statusCode)) await _clear();
      rethrow;
    }
  }

  @override
  Future<void> refresh() =>
      _refreshing ??= _queue(_renew, validating: true).whenComplete(() {
        _refreshing = null;
      });

  @override
  Future<void> setSession(AuthSession<P> session) =>
      _queue(() => _adopt(session, event: AuthEventType.login));

  @override
  Future<void> setAccessToken(String? token) => _queue(() async {
    if (!_tokens)
      throw StateError('Cookie sessions do not expose bearer credentials');
    if (_user != null) {
      await _save(token);
      _schedule();
      return;
    }
    _pendingToken = token;
    if (token != null && _pendingUser != null)
      await _adopt(
        AuthSession(_pendingUser!, accessToken: token),
        event: AuthEventType.login,
      );
  });

  @override
  Future<void> setUser(P? profile) => _queue(() async {
    if (profile == null) {
      await _clear();
      return;
    }
    if (_user != null) {
      if (adapter.identity(profile) != adapter.identity(_user!))
        throw const AuthException('auth.error.profileSessionChanged');
      _publish(profile);
      return;
    }
    _pendingUser = profile;
    if (_pendingToken != null)
      await _adopt(
        AuthSession(profile, accessToken: _pendingToken),
        event: AuthEventType.login,
      );
  });

  @override
  Future<void> registerAccount(R registration) => _queue(() async {
    await _request(
      'POST',
      adapter.registerEndpoint,
      establish: AuthEventType.register,
      data: adapter.body(
        adapter.registration(registration),
        operation: AuthEventType.register,
      ),
    );
  });

  @override
  Future<bool> login({
    required String identifier,
    required String password,
    String? twoFactorToken,
    bool? remember,
  }) => _queue(() async {
    final result = await _request(
      'POST',
      adapter.loginEndpoint,
      establish: AuthEventType.login,
      data: adapter.body({
        if (identifier.contains('@'))
          'email': identifier
        else
          'username': identifier,
        'password': password,
        'twoFactorToken': ?twoFactorToken,
        'remember': ?remember,
      }, operation: AuthEventType.login),
    );
    return result['twoFactorRequired'] != true;
  });

  @override
  Uri oauthUri(String provider, {String redirectTo = '/'}) {
    if (!RegExp(r'^[A-Za-z0-9_-]+$').hasMatch(provider) ||
        adapter.oauthProviders?.contains(provider) == false ||
        !redirectTo.startsWith('/') ||
        redirectTo.startsWith('//') ||
        redirectTo.contains('\\')) {
      throw ArgumentError('Invalid OAuth provider or redirect path.');
    }
    return _transport
        .endpoint('${adapter.oauthAuthorizeEndpoint}/$provider')
        .replace(queryParameters: {'redirect_to': redirectTo});
  }

  @override
  Future<void> loginOAuth({
    required String provider,
    required String code,
    required String state,
    String? codeVerifier,
  }) => _queue(() async {
    if (adapter.oauthProviders?.contains(provider) == false)
      throw ArgumentError('Unsupported OAuth provider');
    await _request(
      'POST',
      adapter.oauthEndpoint,
      establish: AuthEventType.login,
      data: {
        'server': provider,
        'code': code,
        'state': state,
        'codeVerifier': ?codeVerifier,
      },
    );
  });

  @override
  Future<void> forgotPassword(String email) => _queue(() async {
    await _request(
      'POST',
      adapter.forgotPasswordEndpoint,
      data: {'email': email},
    );
  });

  @override
  Future<void> resetPassword({
    required String token,
    required String password,
  }) => _queue(() async {
    await _request(
      'POST',
      adapter.resetPasswordEndpoint,
      data: {'token': token, 'password': password},
    );
  });

  Future<T> _self<T>(Future<T> Function(P) action, {String scope = 'profile'}) {
    final session = _session;
    return _queue(() {
      if (_session != session)
        throw AuthException('auth.error.${scope}SessionChanged');
      final profile = _user;
      if (profile == null)
        throw AuthException('auth.error.${scope}RequiresSignIn');
      return action(profile);
    });
  }

  @override
  Future<void> saveProfile(U patch) => _self((profile) async {
    final path = adapter.profileEndpoint?.call(profile) ?? 'auth/profile';
    final response = await _request(
      adapter.profileMethod.name.toUpperCase(),
      path,
      authenticated: true,
      data: adapter.body(adapter.update(patch)),
    );
    final merged = adapter.merge(profile, patch, response);
    if (adapter.identity(merged) != adapter.identity(profile))
      throw const AuthException('auth.error.invalidResponse');
    _publish(merged);
  });

  @override
  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  }) => _self((profile) async {
    await _request(
      adapter.passwordMethod.name.toUpperCase(),
      adapter.passwordEndpoint?.call(profile) ?? 'auth/password/change',
      authenticated: true,
      data: {'currentPassword': currentPassword, 'newPassword': newPassword},
    );
  }, scope: 'password');

  @override
  Future<void> logout() => _queue(() async {
    final path = adapter.logoutEndpoint;
    final token = _token;
    final revoke = token != null || isAuthenticated || _cookieCandidate;
    if (!_tokens) _marker.signedOut = true;
    await _clear();
    if (!_closed) _state.value = AuthState(status: AuthStatus.unauthenticated);
    if (revoke && path != null && path.isNotEmpty) {
      try {
        await _transport.send('POST', path, credential: token);
      } on AuthException {
        // A failed remote revocation must never restore the signed-out user.
      }
    }
  });
}

String _userPath(User user) => 'users/${Uri.encodeComponent(user.id)}';

final usersAdapter = AuthAdapter<User, AuthJson, AuthJson>(
  identity: (user) => user.id,
  readProfile: (response) {
    final data = response['user'] ?? response['props'];
    if (data is! AuthJson)
      throw const AuthException('auth.error.invalidResponse');
    return User.fromJson({
      ...data,
      for (final key in ['twoFactorEnabled', 'hasPendingTwoFactor', 'plan'])
        if (response.containsKey(key)) key: response[key],
    });
  },
  registration: (data) => data,
  update: (data) => data,
  merge: (user, patch, response) {
    final changed = response['props'];
    if (changed is! AuthJson)
      throw const AuthException('auth.error.invalidResponse');
    return User.fromJson({...user.fields, ...changed});
  },
  profileEndpoint: _userPath,
  passwordEndpoint: (user) => '${_userPath(user)}/password',
  passwordMethod: AuthWrite.patch,
  loginEndpoint: 'users/log-in',
  registerEndpoint: 'users',
  forgotPasswordEndpoint: 'users/forgot-password',
  resetPasswordEndpoint: 'users/reset-password',
  refreshEndpoint: null,
);

/// Default API bindings. Browser sessions stay in an HttpOnly cookie.
class AuthClient extends TypedAuthClient<User, AuthJson, AuthJson>
    implements AuthProvider {
  AuthClient({
    super.apiBase,
    super.onEnvelopeMismatch,
    super.httpClient,
    super.tokenStore,
    super.timeout,
    super.hasSessionHint,
    super.cookieRestore,
    super.shouldRestoreUser,
    super.storagePrefix,
    super.signOutMarker,
  }) : super(adapter: usersAdapter);

  @override
  Future<void> register({
    required String username,
    required String email,
    required String password,
    String? name,
  }) => registerAccount({
    'username': username,
    'email': email,
    'password': password,
    'name': ?name,
  });

  @override
  Future<void> updateProfile({
    String? name,
    String? email,
    String? username,
    String? currentPassword,
    String? bio,
    String? avatar,
  }) => saveProfile({
    'name': ?name,
    'email': ?email,
    'username': ?username,
    'currentPassword': ?currentPassword,
    'bio': ?bio,
    'avatar': ?avatar,
  });

  @override
  Future<AuthJson> setupTwoFactor() => _self(
    (user) => _request(
      'POST',
      '${_userPath(user)}/verify-two-factor',
      authenticated: true,
      data: {'action': 'setup'},
    ),
  );

  @override
  Future<void> setTwoFactor({required bool enabled, required String token}) =>
      _self((user) async {
        final result = await _request(
          'POST',
          '${_userPath(user)}/verify-two-factor',
          authenticated: true,
          data: {'action': enabled ? 'enable' : 'disable', 'token': token},
        );
        if (result['twoFactorEnabled'] != enabled)
          throw const AuthException('auth.error.invalidResponse');
        _publish(User.fromJson({...user.fields, 'twoFactorEnabled': enabled}));
      });

  @override
  Future<void> deleteAccount() => _self((user) async {
    await _request('DELETE', _userPath(user), authenticated: true);
    await _clear();
  });
}
