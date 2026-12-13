import 'contracts.dart';
import 'token.dart';

import 'package:http/browser_client.dart';
import 'package:web/web.dart' as web;

BrowserClient defaultClient() => BrowserClient()..withCredentials = true;

bool hasSessionHint() =>
    web.document.cookie.split(';').any((entry) => entry.trim() == 'mol_auth=1');

SignOutMarker signOutMarker(String prefix) =>
    _BrowserMarker('${prefix}signedOut');

/// Probes `window.localStorage` or `window.sessionStorage` before exposing it.
/// Returns `null` when storage is blocked (`SecurityError` / full quota).
KeyValueStorage? webStorage(
  BrowserStorageKind kind, {
  void Function(String message, Object error)? onWarning,
}) {
  try {
    final storage = kind == BrowserStorageKind.session
        ? web.window.sessionStorage
        : web.window.localStorage;
    const probe = '__molecule_auth_probe__';
    storage.setItem(probe, probe);
    storage.removeItem(probe);
    return _WebKeyValueStorage(storage);
  } catch (error) {
    onWarning?.call(
      'The ${kind.name} Web Storage area is not usable; keeping auth tokens in memory',
      error,
    );
    return null;
  }
}

final class _WebKeyValueStorage implements KeyValueStorage {
  const _WebKeyValueStorage(this._storage);

  final web.Storage _storage;

  @override
  String? getItem(String key) => _storage.getItem(key);

  @override
  void setItem(String key, String value) => _storage.setItem(key, value);

  @override
  void removeItem(String key) => _storage.removeItem(key);
}

/// Only the local sign-out decision is persisted. The session stays HTTP-only.
class _BrowserMarker implements SignOutMarker {
  _BrowserMarker(this.key);
  final String key;
  bool _fallback = false;
  @override
  bool get signedOut {
    try {
      return web.window.localStorage.getItem(key) == '1';
    } catch (_) {
      return _fallback;
    }
  }

  @override
  set signedOut(bool value) {
    _fallback = value;
    try {
      if (value) {
        web.window.localStorage.setItem(key, '1');
      } else {
        web.window.localStorage.removeItem(key);
      }
    } catch (_) {
      // Sandboxed web views may deny Web Storage.
    }
  }
}
