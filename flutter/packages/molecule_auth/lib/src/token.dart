import 'dart:convert';

import 'contracts.dart';
import 'models.dart';
import 'native.dart' if (dart.library.js_interop) 'browser.dart' as platform;

/// Which Web Storage area persists browser credentials.
enum BrowserStorageKind { local, session }

/// Synchronous key-value storage contract matching Web Storage (`Storage`).
abstract interface class KeyValueStorage {
  String? getItem(String key);
  void setItem(String key, String value);
  void removeItem(String key);
}

/// Process-local in-memory [KeyValueStorage] implementation.
final class MemoryKeyValueStorage implements KeyValueStorage {
  final Map<String, String> _values = <String, String>{};

  @override
  String? getItem(String key) => _values[key];

  @override
  void setItem(String key, String value) => _values[key] = value;

  @override
  void removeItem(String key) => _values.remove(key);
}

/// Process-local in-memory [TokenStore] implementation.
final class MemoryTokenStore implements TokenStore {
  MemoryTokenStore([this._value]);
  String? _value;

  @override
  Future<String?> read() async => _value;

  @override
  Future<void> write(String? token) async {
    _value = token;
  }
}

/// Safe Web Storage adapter that degrades to an in-memory map when storage is
/// unavailable, blocked (`SecurityError`), or over quota (`QuotaExceededError`).
KeyValueStorage createBrowserStorageAdapter({
  BrowserStorageKind kind = BrowserStorageKind.local,
  KeyValueStorage? storage,
  void Function(String message, Object error)? onWarning,
}) => _SafeBrowserStorageAdapter(
  kind: kind,
  storage: storage,
  onWarning: onWarning,
);

final class _SafeBrowserStorageAdapter implements KeyValueStorage {
  _SafeBrowserStorageAdapter({
    required this.kind,
    KeyValueStorage? storage,
    this.onWarning,
  }) : _explicit = storage;

  final BrowserStorageKind kind;
  final KeyValueStorage? _explicit;
  final void Function(String message, Object error)? onWarning;
  final Map<String, String> _memory = <String, String>{};
  KeyValueStorage? _resolved;
  bool _warned = false;

  void _warn(String message, Object error) {
    try {
      onWarning?.call(message, error);
    } catch (_) {
      // Warning hooks must never break token storage.
    }
  }

  KeyValueStorage? _resolve() {
    if (_explicit != null) return _explicit;
    if (_resolved != null) return _resolved;
    final store = platform.webStorage(
      kind,
      onWarning: _warned
          ? null
          : (message, error) {
              _warned = true;
              _warn(message, error);
            },
    );
    if (store != null) _resolved = store;
    return store;
  }

  @override
  String? getItem(String key) {
    final store = _resolve();
    if (store == null) return _memory[key];
    try {
      return store.getItem(key) ?? _memory[key];
    } catch (error) {
      _warn(
        'Reading a stored auth value failed; falling back to memory',
        error,
      );
      return _memory[key];
    }
  }

  @override
  void setItem(String key, String value) {
    final store = _resolve();
    if (store == null) {
      _memory[key] = value;
      return;
    }
    try {
      store.setItem(key, value);
      _memory.remove(key);
    } catch (error) {
      _warn(
        'Storing an auth value failed; keeping it in memory for this page',
        error,
      );
      _memory[key] = value;
    }
  }

  @override
  void removeItem(String key) {
    _memory.remove(key);
    final store = _resolve();
    if (store == null) return;
    try {
      store.removeItem(key);
    } catch (error) {
      _warn('Clearing a stored auth value failed', error);
    }
  }
}

/// Web Storage-backed [TokenStore] supporting `localStorage` and
/// `sessionStorage` with `remember` persistence switching, custom [tokenKey],
/// and automatic fallback to in-memory storage on `SecurityError`/quota errors.
final class BrowserTokenStore implements TokenStore {
  BrowserTokenStore({
    this.storagePrefix = 'molecule:auth:',
    this.tokenKey,
    this.key = 'accessToken',
    BrowserStorageKind kind = BrowserStorageKind.local,
    KeyValueStorage? localStorage,
    KeyValueStorage? sessionStorage,
    void Function(String message, Object error)? onWarning,
  }) : _kind = kind,
       _local = createBrowserStorageAdapter(
         kind: BrowserStorageKind.local,
         storage: localStorage,
         onWarning: onWarning,
       ),
       _session = createBrowserStorageAdapter(
         kind: BrowserStorageKind.session,
         storage: sessionStorage,
         onWarning: onWarning,
       );

  final String storagePrefix;
  final String? tokenKey;
  final String key;
  final KeyValueStorage _local;
  final KeyValueStorage _session;
  BrowserStorageKind _kind;

  /// Exact key used in Web Storage.
  String get effectiveKey => tokenKey ?? '$storagePrefix$key';

  BrowserStorageKind get kind => _kind;

  /// `true` when persisting in `localStorage`, `false` for `sessionStorage`.
  bool get remember => _kind == BrowserStorageKind.local;

  KeyValueStorage get _active =>
      _kind == BrowserStorageKind.local ? _local : _session;

  KeyValueStorage get _inactive =>
      _kind == BrowserStorageKind.local ? _session : _local;

  /// Switches between `localStorage` (`remember: true`) and `sessionStorage`
  /// (`remember: false`), migrating any stored credential cleanly.
  void setRemember(bool value) =>
      setKind(value ? BrowserStorageKind.local : BrowserStorageKind.session);

  void setKind(BrowserStorageKind next) {
    if (_kind == next) return;
    final current = _active.getItem(effectiveKey);
    _active.removeItem(effectiveKey);
    _kind = next;
    if (current != null) {
      _active.setItem(effectiveKey, current);
    }
  }

  @override
  Future<String?> read() async => _active.getItem(effectiveKey);

  @override
  Future<void> write(String? token) async {
    if (token == null) {
      _local.removeItem(effectiveKey);
      _session.removeItem(effectiveKey);
      return;
    }
    _inactive.removeItem(effectiveKey);
    _active.setItem(effectiveKey, token);
  }
}

/// Structured token and cached-profile storage matching upstream `TokenStorage`.
final class TokenStorage {
  TokenStorage({
    KeyValueStorage? storage,
    this.prefix = 'molecule:auth:',
    this.tokenKey,
  }) : _adapter = storage ?? MemoryKeyValueStorage();

  final KeyValueStorage _adapter;
  final String prefix;
  final String? tokenKey;

  String get _accessTokenKey => tokenKey ?? '${prefix}accessToken';

  String? _get(String name) => _adapter.getItem('$prefix$name');

  void _set(String name, String? value) {
    if (value == null) {
      _adapter.removeItem('$prefix$name');
    } else {
      _adapter.setItem('$prefix$name', value);
    }
  }

  String? getAccessToken() => _adapter.getItem(_accessTokenKey);

  void setAccessToken(String? token) {
    if (token == null) {
      _adapter.removeItem(_accessTokenKey);
    } else {
      _adapter.setItem(_accessTokenKey, token);
    }
  }

  String? getRefreshToken() => _get('refreshToken');

  void setRefreshToken(String? token) => _set('refreshToken', token);

  AuthJson? getUser() {
    final raw = _get('user');
    if (raw == null || raw.isEmpty) return null;
    try {
      final decoded = jsonDecode(raw);
      return decoded is AuthJson ? decoded : null;
    } on FormatException {
      return null;
    }
  }

  void setUser(AuthJson? user) =>
      _set('user', user == null ? null : jsonEncode(user));

  void clear() {
    setAccessToken(null);
    setRefreshToken(null);
    setUser(null);
  }

  /// [TokenStore] view over the access token slot.
  TokenStore get accessTokenStore =>
      _SlotTokenStore(getAccessToken, setAccessToken);

  /// [TokenStore] view over the refresh token slot.
  TokenStore get refreshTokenStore =>
      _SlotTokenStore(getRefreshToken, setRefreshToken);
}

final class _SlotTokenStore implements TokenStore {
  const _SlotTokenStore(this._read, this._write);

  final String? Function() _read;
  final void Function(String? value) _write;

  @override
  Future<String?> read() async => _read();

  @override
  Future<void> write(String? token) async => _write(token);
}

/// Creates a [TokenStorage] backed by memory or a custom [KeyValueStorage].
TokenStorage createTokenStorage({
  KeyValueStorage? storage,
  String prefix = 'molecule:auth:',
  String? tokenKey,
}) => TokenStorage(storage: storage, prefix: prefix, tokenKey: tokenKey);

final _credentialParam = RegExp(
  r'^(?:.*(?:password|passwd|pwd|secret|token|authorization|cookie|credential|signature|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?id)|key|code|state|auth|sig|jwt|bearer)$',
  caseSensitive: false,
);

final _credentialHeaderText = RegExp(
  r'\b(Bearer|Basic)\s+[^\s,;]+',
  caseSensitive: false,
);

final _inlineCredentialAssign = RegExp(
  r'(\b(?:token|access_token|refresh_token|id_token|secret|password|passwd|api[_-]?key|authorization|cookie)\s*[:=]\s*)([^\s&;,#]+)',
  caseSensitive: false,
);

final _urlWithUserInfo = RegExp(
  r'([a-zA-Z][a-zA-Z0-9+.-]*://|//)([^/\s@?#]+)@',
);

final _queryOrFragmentParam = RegExp(r'([?&#])([^=&#\s]+)=([^&#\s]*)');

/// Redacts userinfo and credential query/fragment parameters from a URL or text
/// containing one while preserving scheme, host, path, and safe parameters.
String redactAuthUrl(String input) {
  var result = input.replaceAllMapped(
    _urlWithUserInfo,
    (match) => '${match.group(1)}[REDACTED]@',
  );
  result = result.replaceAllMapped(_queryOrFragmentParam, (match) {
    final sep = match.group(1)!;
    final name = match.group(2)!;
    final value = match.group(3)!;
    if (_credentialParam.hasMatch(name) && value.isNotEmpty) {
      return '$sep$name=[REDACTED]';
    }
    return match.group(0)!;
  });
  result = result.replaceAllMapped(
    _credentialHeaderText,
    (match) => '${match.group(1)} [REDACTED]',
  );
  return result;
}

/// Recursively redacts credential keys, sensitive echoes, bearer headers, and
/// URL tokens from an auth error payload while preserving validation structure.
Map<String, Object?> redactAuthData(
  Map<String, Object?> data, {
  Set<String> sensitive = const {},
}) {
  Object? scrub(Object? value) {
    if (value is Map) {
      final out = <String, Object?>{};
      for (final entry in value.entries) {
        final key = entry.key.toString();
        final isSafeMeta =
            key == 'errorKey' || key == 'errorCode' || key == 'statusCode';
        if (!isSafeMeta && _credentialParam.hasMatch(key)) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = scrub(entry.value);
        }
      }
      return Map<String, Object?>.unmodifiable(out);
    }
    if (value is List) {
      return List<Object?>.unmodifiable(value.map(scrub));
    }
    if (value is String) {
      var text = redactAuthUrl(value);
      text = text.replaceAllMapped(
        _inlineCredentialAssign,
        (match) => '${match.group(1)}[REDACTED]',
      );
      for (final secret in sensitive) {
        if (secret.isNotEmpty && text.contains(secret)) {
          text = text.replaceAll(secret, '[REDACTED]');
        }
      }
      return text;
    }
    return value;
  }

  return scrub(data) as Map<String, Object?>;
}

/// Parses untrusted JWT metadata for scheduling only. The API verifies identity.
AuthJson? parseJwt(String token) {
  final parts = token.split('.');
  if (parts.length != 3) return null;
  try {
    final payload = jsonDecode(
      utf8.decode(base64Url.decode(base64Url.normalize(parts[1]))),
    );
    return payload is AuthJson ? payload : null;
  } on FormatException {
    return null;
  }
}

DateTime? tokenExpiration(String token) {
  final seconds = parseJwt(token)?['exp'];
  if (seconds is! num || !seconds.isFinite || seconds.abs() > 8640000000000)
    return null;
  return DateTime.fromMillisecondsSinceEpoch(
    (seconds * 1000).round(),
    isUtc: true,
  );
}

bool isTokenExpired(
  String token, {
  Duration buffer = Duration.zero,
  DateTime? now,
}) {
  final expires = tokenExpiration(token);
  return expires == null ||
      !expires.isAfter((now ?? DateTime.now()).add(buffer));
}
