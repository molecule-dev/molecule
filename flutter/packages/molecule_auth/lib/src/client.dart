import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'models.dart';
import 'provider.dart';
import 'native.dart' if (dart.library.js_interop) 'browser.dart' as platform;

typedef _Json = Map<String, dynamic>;

/// Users resource client. Web sessions rely exclusively on the browser's
/// HttpOnly cookie. Native apps may supply a secure [TokenStore] for restarts.
/// An injected HTTP client remains owned by the caller.
class AuthClient extends ChangeNotifier implements AuthProvider {
  AuthClient({
    Uri? apiBase,
    http.Client? httpClient,
    TokenStore? tokenStore,
    this.timeout = const Duration(seconds: 30),
    bool Function()? hasSessionHint,
  }) : _base = _apiRoot(apiBase ?? Uri.base.resolve('/api/')),
       _http = httpClient ?? platform.defaultClient(),
       _ownsClient = httpClient == null,
       _store = kIsWeb ? null : tokenStore,
       _hasSessionHint = hasSessionHint ?? platform.hasSessionHint;

  static Uri _apiRoot(Uri uri) {
    if (!{'https', 'http'}.contains(uri.scheme) ||
        uri.host.isEmpty ||
        uri.hasQuery ||
        uri.hasFragment ||
        uri.userInfo.isNotEmpty) {
      throw ArgumentError('An absolute HTTP(S) apiBase is required.');
    }
    return uri.path.endsWith('/') ? uri : uri.replace(path: '${uri.path}/');
  }

  final Uri _base;
  final http.Client _http;
  final bool _ownsClient;
  final TokenStore? _store;
  final bool Function() _hasSessionHint;
  final Duration timeout;
  User? _user;
  String? _token;
  int _session = 0;
  bool _closed = false;
  Future<void> _tail = Future.value();

  @override
  User? get user => _user;
  @override
  int get sessionRevision => _session;
  @override
  bool get isAuthenticated => _user != null;

  /// Available on native only. Web callers use the HttpOnly cookie.
  @override
  String? get accessToken => _user == null ? null : _token;

  Future<void>? _initialization;

  /// Share one initialization request across the router, HTTP gate and UI.
  @override
  Future<void> initialize() => _initialization ??= restore();

  @override
  void dispose() {
    _closed = true;
    if (_ownsClient) _http.close();
    super.dispose();
  }

  // Serialize cookie mutations too. Dropping stale Dart results alone would
  // still let a late Set-Cookie response overwrite a newer browser session.
  Future<T> _queue<T>(Future<T> Function() action) {
    final result = _tail.then((_) {
      if (_closed) throw StateError('AuthClient is disposed');
      return action();
    });
    // The returned result carries failures to the caller. Subsequent requests
    // must proceed even after a failed login or network outage.
    _tail = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }

  void _publish(User? user) {
    _user = user;
    if (!_closed) notifyListeners();
  }

  Future<void> _save(String? token) async {
    if (kIsWeb) return;
    await _store?.write(token);
    _token = token;
  }

  Future<void> _clear() async {
    _session++;
    _token = null;
    _publish(null);
    await _store?.write(null);
  }

  Future<_Json> _request(
    String method,
    String path, {
    _Json? data,
    bool authenticated = false,
    bool establish = false,
  }) async {
    final abort = Completer<void>();
    final request =
        http.AbortableRequest(
            method,
            _base.resolve(path),
            abortTrigger: abort.future,
          )
          ..followRedirects = false
          ..headers['Accept'] = 'application/json';
    if (authenticated && _token != null) {
      request.headers['Authorization'] = 'Bearer $_token';
    }
    if (data != null) {
      request.headers['Content-Type'] = 'application/json; charset=utf-8';
      request.body = jsonEncode(data);
    }
    final http.Response response;
    try {
      response = await _http
          .send(request)
          .then(http.Response.fromStream)
          .timeout(timeout);
    } on TimeoutException {
      abort.complete();
      throw const AuthException('auth.error.requestTimedOut');
    } on http.ClientException {
      throw const AuthException('auth.error.requestFailed');
    }
    final status = response.statusCode;
    if (authenticated && status == 401) await _clear();
    final Object? decoded;
    try {
      decoded = response.bodyBytes.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(utf8.decode(response.bodyBytes));
    } on FormatException {
      throw AuthException('auth.error.requestFailed', statusCode: status);
    }
    if (decoded is! _Json) {
      throw AuthException('auth.error.invalidResponse', statusCode: status);
    }
    if (status < 200 || status >= 300) {
      throw AuthException(
        decoded['errorKey'] is String
            ? decoded['errorKey']
            : 'auth.error.requestFailed',
        statusCode: status,
        message: decoded['error'] is String ? decoded['error'] : null,
      );
    }
    if (status == 206 || decoded['twoFactorRequired'] == true) {
      if (path == 'users/log-in' && decoded['twoFactorRequired'] == true) {
        return decoded;
      }
      throw const AuthException('auth.error.invalidResponse');
    }
    final authorization =
        response.headers.entries
            .where((entry) => entry.key.toLowerCase() == 'authorization')
            .firstOrNull
            ?.value ??
        '';
    // A sliding refresh may echo the *old* token in /me while returning
    // the replacement in the Authorization response header.
    final bearer = RegExp(
      r'^Bearer (\S+)$',
      caseSensitive: false,
    ).firstMatch(authorization)?.group(1);
    if (establish) {
      final profile = _profile(decoded);
      final credential = bearer ?? decoded['accessToken'];
      if (!kIsWeb && (credential is! String || credential.isEmpty)) {
        throw const AuthException('auth.error.invalidResponse');
      }
      if (!kIsWeb) await _save(credential as String);
      _session++;
      _publish(profile);
    } else if (authenticated && bearer != null && path != 'users/logout') {
      await _save(bearer);
    }
    return decoded;
  }

  User _profile(_Json response) {
    final data = response['user'] ?? response['props'];
    if (data is! _Json) throw const AuthException('auth.error.invalidResponse');
    return User.fromJson({
      ...data,
      for (final key in ['twoFactorEnabled', 'hasPendingTwoFactor', 'plan'])
        if (response.containsKey(key)) key: response[key],
    });
  }

  /// Restore via the server, never by trusting a cached profile or cookie hint.
  @override
  Future<void> restore() => _queue(() async {
    _token ??= await _store?.read();
    if (_token == null && (!_hasSessionHint() || !kIsWeb)) {
      if (_user != null) await _clear();
      return;
    }
    try {
      final response = await _request('GET', 'users/me', authenticated: true);
      final profile = _profile(response);
      if (profile.id != _user?.id) _session++;
      _publish(profile);
    } on AuthException catch (error) {
      if (error.statusCode != 401) rethrow;
    }
  });

  @override
  Future<void> register({
    required String username,
    required String email,
    required String password,
    String? name,
  }) => _queue(() async {
    await _request(
      'POST',
      'users',
      establish: true,
      data: {
        'username': username,
        'email': email,
        'password': password,
        'name': ?name,
      },
    );
  });

  /// False means the caller must resubmit with a two-factor token.
  @override
  Future<bool> login({
    required String identifier,
    required String password,
    String? twoFactorToken,
  }) => _queue(() async {
    final result = await _request(
      'POST',
      'users/log-in',
      establish: true,
      data: {
        if (identifier.contains('@'))
          'email': identifier
        else
          'username': identifier,
        'password': password,
        'twoFactorToken': ?twoFactorToken,
      },
    );
    return result['twoFactorRequired'] != true;
  });

  /// Open this URL as a top-level browser navigation. Exchange the code using
  /// the same cookie jar so the server can verify its one-time OAuth state.
  @override
  Uri oauthUri(String provider, {String redirectTo = '/'}) {
    if (!RegExp(r'^[A-Za-z0-9_-]+$').hasMatch(provider) ||
        !redirectTo.startsWith('/') ||
        redirectTo.startsWith('//') ||
        redirectTo.contains('\\')) {
      throw ArgumentError('Invalid OAuth provider or redirect path.');
    }
    return _base
        .resolve('users/oauth/$provider')
        .replace(queryParameters: {'redirect_to': redirectTo});
  }

  @override
  Future<void> loginOAuth({
    required String provider,
    required String code,
    required String state,
    String? codeVerifier,
  }) => _queue(() async {
    await _request(
      'POST',
      'users/log-in/oauth',
      establish: true,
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
    await _request('POST', 'users/forgot-password', data: {'email': email});
  });

  @override
  Future<void> resetPassword({
    required String token,
    required String password,
  }) => _queue(() async {
    await _request(
      'POST',
      'users/reset-password',
      data: {'token': token, 'password': password},
    );
  });

  Future<T> _self<T>(
    Future<T> Function(String) action, {
    String scope = 'profile',
  }) {
    final session = _session;
    return _queue(() {
      if (_session != session)
        throw AuthException('auth.error.${scope}SessionChanged');
      final id = user?.id;
      if (id == null) throw AuthException('auth.error.${scope}RequiresSignIn');
      return action('users/${Uri.encodeComponent(id)}');
    });
  }

  @override
  Future<void> updateProfile({
    String? name,
    String? email,
    String? username,
    String? currentPassword,
    String? bio,
    String? avatar,
  }) => _self((path) async {
    final response = await _request(
      'PATCH',
      path,
      authenticated: true,
      data: {
        'name': ?name,
        'email': ?email,
        'username': ?username,
        'currentPassword': ?currentPassword,
        'bio': ?bio,
        'avatar': ?avatar,
      },
    );
    // The API returns a partial patch, not a complete user.
    final patch = response['props'];
    if (patch is! _Json ||
        (patch.containsKey('id') && patch['id'] != user!.id)) {
      throw const AuthException('auth.error.invalidResponse');
    }
    _publish(User.fromJson({...user!.fields, ...patch}));
  });

  @override
  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  }) => _self((path) async {
    await _request(
      'PATCH',
      '$path/password',
      authenticated: true,
      data: {'currentPassword': currentPassword, 'newPassword': newPassword},
    );
  }, scope: 'password');

  @override
  Future<Map<String, dynamic>> setupTwoFactor() => _self(
    (path) => _request(
      'POST',
      '$path/verify-two-factor',
      authenticated: true,
      data: {'action': 'setup'},
    ),
  );

  @override
  Future<void> setTwoFactor({required bool enabled, required String token}) =>
      _self((path) async {
        final result = await _request(
          'POST',
          '$path/verify-two-factor',
          authenticated: true,
          data: {'action': enabled ? 'enable' : 'disable', 'token': token},
        );
        if (result['twoFactorEnabled'] != enabled)
          throw const AuthException('auth.error.invalidResponse');
        _publish(User.fromJson({...user!.fields, 'twoFactorEnabled': enabled}));
      });

  @override
  Future<void> deleteAccount() => _self((path) async {
    await _request('DELETE', path, authenticated: true);
    await _clear();
  });

  @override
  Future<void> logout() => _queue(() async {
    try {
      await _request('POST', 'users/logout', authenticated: true);
    } on AuthException catch (error) {
      if (error.statusCode == 401) return;
      rethrow;
    }
    await _clear();
  });
}
