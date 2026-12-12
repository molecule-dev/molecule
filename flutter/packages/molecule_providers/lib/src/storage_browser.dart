import 'dart:js_interop';

import 'package:flutter/foundation.dart';
import 'package:web/web.dart' as web;

import 'local_storage.dart';

StorageArea openArea(bool session) {
  try {
    final area = session ? web.window.sessionStorage : web.window.localStorage;
    final probe = '__molecule_probe_${DateTime.now().microsecondsSinceEpoch}';
    if (area.getItem(probe) == null) {
      area.setItem(probe, '');
      area.removeItem(probe);
    }
    return _BrowserArea(area);
  } catch (_) {
    return MemoryArea();
  }
}

class _BrowserArea implements StorageArea {
  _BrowserArea(this.area);
  final web.Storage area;
  String? read(String key) => area.getItem(key);
  void write(String key, String value) {
    try {
      area.setItem(key, value);
    } catch (e) {
      if (e.toString().contains('QuotaExceededError') ||
          e.toString().contains('NS_ERROR_DOM_QUOTA_REACHED'))
        throw StorageQuotaExceeded(e);
      rethrow;
    }
  }

  void remove(String key) => area.removeItem(key);
  Set<String> keys() => {for (var i = 0; i < area.length; i++) ?area.key(i)};
  VoidCallback subscribe(String key, ValueChanged<String?> callback) {
    final listener = ((web.StorageEvent event) {
      if (event.storageArea != null && event.storageArea != area) return;
      if (event.key != null && event.key != key) return;
      callback(event.newValue);
    }).toJS;
    web.window.addEventListener('storage', listener);
    return () => web.window.removeEventListener('storage', listener);
  }
}
