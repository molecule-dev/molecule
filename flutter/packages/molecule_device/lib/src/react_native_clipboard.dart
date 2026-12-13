import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show ValueChanged, VoidCallback;

import 'clipboard.dart';

/// Native bridge matching `@react-native-clipboard/clipboard`.
abstract interface class ReactNativeClipboardBridge {
  Future<String> getString();
  FutureOr<void> setString(String text);
  Future<bool> hasString();
  bool get supportsImageRead;
  bool get supportsImageWrite;
  Future<String?> getImage();
  FutureOr<void> setImage(String image);
  Future<bool> hasImage();
}

/// Configuration for [ReactNativeClipboard].
class ReactNativeClipboardConfig {
  const ReactNativeClipboardConfig({
    this.pollForChanges = false,
    this.pollInterval = const Duration(seconds: 1),
  });

  final bool pollForChanges;
  final Duration pollInterval;
}

/// React Native clipboard provider backed by `@react-native-clipboard/clipboard`.
class ReactNativeClipboard extends ClipboardProvider {
  ReactNativeClipboard(
    this.bridge, {
    this.config = const ReactNativeClipboardConfig(),
  });

  final ReactNativeClipboardBridge bridge;
  final ReactNativeClipboardConfig config;
  final _timers = <Timer>{};

  @override
  ClipboardCapabilities get capabilities => ClipboardCapabilities(
    canRead: true,
    canWrite: true,
    canReadImage: bridge.supportsImageRead,
    canWriteImage: bridge.supportsImageWrite,
    canReadHtml: false,
    availableTypes: {
      'text/plain',
      if (bridge.supportsImageRead || bridge.supportsImageWrite) 'image/png',
    },
  );

  @override
  Future<void> write(ClipboardContent content, {WriteOptions? options}) async {
    if (content.text != null) {
      await bridge.setString(content.text!);
      return;
    }
    if (content.html != null) {
      await bridge.setString(content.html!);
      return;
    }
    if (content.url != null) {
      await bridge.setString(content.url.toString());
      return;
    }
    if (content.image != null && bridge.supportsImageWrite) {
      await bridge.setImage(content.imageUri.toString());
      return;
    }
    final raw = content.data;
    if (raw != null && raw.value is String) {
      await bridge.setString(raw.value as String);
    }
  }

  @override
  Future<void> writeText(String text) async {
    await bridge.setString(text);
  }

  @override
  Future<void> writeHtml(String html, {String? fallbackText}) async {
    await bridge.setString(html);
  }

  @override
  Future<void> writeImage(Uint8List image, {String type = 'image/png'}) async {
    if (bridge.supportsImageWrite) {
      await bridge.setImage(
        Uri.dataFromBytes(image, mimeType: type).toString(),
      );
    }
  }

  @override
  Future<ClipboardContent> read({Set<String>? preferredTypes}) async {
    final text = await bridge.getString();
    return ClipboardContent(text: text);
  }

  @override
  Future<String> readText() => bridge.getString();

  @override
  Future<String?> readHtml() async => null;

  @override
  Future<Uri?> readImage() async {
    if (!bridge.supportsImageRead) return null;
    final raw = await bridge.getImage();
    if (raw == null || raw.isEmpty) return null;
    if (raw.startsWith('data:')) return Uri.tryParse(raw);
    try {
      return Uri.dataFromBytes(base64Decode(raw), mimeType: 'image/png');
    } catch (_) {
      return Uri.tryParse(raw);
    }
  }

  @override
  Future<void> clear() async {
    await bridge.setString('');
  }

  @override
  Future<bool> hasContent() => bridge.hasString();

  @override
  Future<Set<String>> getAvailableTypes() async {
    final types = <String>{};
    if (await bridge.hasString()) types.add('text/plain');
    if (bridge.supportsImageRead && await bridge.hasImage()) {
      types.add('image/png');
    }
    return types;
  }

  @override
  VoidCallback onChange(ValueChanged<ClipboardChangeEvent> callback) {
    if (!config.pollForChanges) return () {};
    var lastContent = '';
    var inFlight = false;
    var cancelled = false;
    late final Timer timer;
    timer = Timer.periodic(config.pollInterval, (_) async {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        final current = await bridge.getString();
        if (!cancelled && current != lastContent) {
          lastContent = current;
          callback((
            hasContent: current.isNotEmpty,
            types: current.isNotEmpty ? {'text/plain'} : <String>{},
          ));
        }
      } catch (_) {
        // Polling failure is transient; keep polling until unsubscribed.
      } finally {
        inFlight = false;
      }
    });
    _timers.add(timer);
    return () {
      cancelled = true;
      timer.cancel();
      _timers.remove(timer);
    };
  }

  void dispose() {
    for (final timer in _timers.toList()) {
      timer.cancel();
    }
    _timers.clear();
  }
}
