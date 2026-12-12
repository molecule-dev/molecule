import 'contracts.dart';

import 'package:http/browser_client.dart';
import 'package:web/web.dart' as web;

BrowserClient defaultClient() => BrowserClient()..withCredentials = true;

bool hasSessionHint() =>
    web.document.cookie.split(';').any((entry) => entry.trim() == 'mol_auth=1');

SignOutMarker signOutMarker(String prefix) =>
    _BrowserMarker('${prefix}signedOut');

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
