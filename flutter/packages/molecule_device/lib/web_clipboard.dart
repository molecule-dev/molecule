import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:web/web.dart' as web;

import 'src/clipboard.dart';

class WebClipboard extends ClipboardProvider {
  WebClipboard({this.legacyCopyFallback = true, web.Clipboard? clipboard})
    : _clipboard =
          clipboard ??
          (web.window.navigator.has('clipboard')
              ? web.window.navigator.clipboard
              : null);
  final web.Clipboard? _clipboard;
  final bool legacyCopyFallback;
  bool _has(String key) => _clipboard?.has(key) ?? false;
  @override
  ClipboardCapabilities get capabilities {
    final rich = globalContext.has('ClipboardItem');
    final canRead = _has('readText');
    final canWrite = _has('writeText') || legacyCopyFallback;
    final canReadHtml = rich && _has('read');
    final canReadImage = rich && _has('read');
    final canWriteImage = rich && _has('write');
    return ClipboardCapabilities(
      canRead: canRead,
      canWrite: canWrite,
      canReadHtml: canReadHtml,
      canReadImage: canReadImage,
      canWriteImage: canWriteImage,
      availableTypes: {
        if (canRead || canWrite) 'text/plain',
        if (canReadHtml || canWriteImage) 'text/html',
        if (canReadImage || canWriteImage) 'image/png',
      },
    );
  }

  @override
  Future<void> writeText(String text) async {
    if (_has('writeText')) {
      try {
        await _clipboard!.writeText(text).toDart;
        return;
      } catch (_) {
        if (!legacyCopyFallback) rethrow;
      }
    }
    if (legacyCopyFallback) {
      final body = web.document.body;
      if (body != null) {
        final area = web.HTMLTextAreaElement()
          ..value = text
          ..readOnly = true;
        area.style
          ..position = 'fixed'
          ..top = '0'
          ..left = '-9999px';
        final previous = web.document.activeElement;
        body.append(area);
        var copied = false;
        try {
          area.select();
          try {
            copied = web.document.execCommand('copy');
          } catch (_) {
            copied = false;
          }
        } finally {
          area.remove();
          if (previous != null && previous.isA<web.HTMLElement>()) {
            (previous as web.HTMLElement).focus();
          }
        }
        if (copied) return;
      }
    }
    throw UnsupportedError('Clipboard unavailable');
  }

  @override
  Future<void> write(ClipboardContent content, {WriteOptions? options}) async {
    final raw = content.data;
    final hasRich =
        content.image != null ||
        content.html != null ||
        (raw != null && raw.type != 'text/plain');
    if (!hasRich || !capabilities.canWriteImage) {
      if (content.image != null && content.plain.isEmpty) {
        throw UnsupportedError('Image clipboard unavailable');
      }
      final fallback = content.plain.isNotEmpty
          ? content.plain
          : (raw != null && raw.value is String ? raw.value as String : '');
      return writeText(fallback);
    }
    final parts = JSObject();
    void add(String mime, JSAny data) {
      parts[mime] = web.Blob([data].toJS, web.BlobPropertyBag(type: mime));
    }

    if (content.text != null || content.html != null || content.url != null) {
      add('text/plain', content.plain.toJS);
    }
    if (content.html != null) add('text/html', content.html!.toJS);
    if (content.image != null) {
      if (!content.imageType.startsWith('image/')) {
        throw ArgumentError.value(content.imageType);
      }
      add(content.imageType, content.image!.toJS);
    }
    if (raw != null) {
      final val = raw.value;
      if (val is String) {
        add(raw.type, val.toJS);
      } else if (val is Uint8List) {
        add(raw.type, val.toJS);
      } else {
        throw ArgumentError.value(val, 'data.value');
      }
    }
    await _clipboard!.write([web.ClipboardItem(parts)].toJS).toDart;
  }

  Future<List<web.ClipboardItem>> _items() async =>
      capabilities.canReadImage ? (await _clipboard!.read().toDart).toDart : [];
  @override
  Future<Set<String>> getAvailableTypes() async {
    final types = {
      for (final item in await _items())
        for (final type in item.types.toDart) type.toDart,
    };
    if (types.isEmpty && capabilities.canRead) types.add('text/plain');
    return types;
  }

  @override
  Future<String> readText() async {
    if (!capabilities.canRead) {
      throw UnsupportedError('Clipboard reading unavailable');
    }
    return (await _clipboard!.readText().toDart).toDart;
  }

  @override
  Future<ClipboardContent> read({Set<String>? preferredTypes}) async {
    String? text, html;
    web.Blob? image;
    ClipboardRawData? raw;
    for (final item in await _items()) {
      for (final mime in item.types.toDart) {
        final type = mime.toDart;
        if (preferredTypes != null && !preferredTypes.contains(type)) continue;
        if (type == 'text/plain') {
          text ??=
              (await (await item.getType(type).toDart).text().toDart).toDart;
        } else if (type == 'text/html') {
          html ??=
              (await (await item.getType(type).toDart).text().toDart).toDart;
        } else if (type.startsWith('image/')) {
          image ??= await item.getType(type).toDart;
        } else if (raw == null) {
          final blob = await item.getType(type).toDart;
          final bytes = (await blob.arrayBuffer().toDart).toDart.asUint8List();
          raw = ClipboardRawData(type: type, value: bytes);
        }
      }
    }
    if (text == null &&
        html == null &&
        image == null &&
        raw == null &&
        capabilities.canRead &&
        (preferredTypes == null || preferredTypes.contains('text/plain'))) {
      try {
        text = await readText();
      } catch (_) {
        return const ClipboardContent();
      }
    }
    return ClipboardContent(
      text: text,
      html: html,
      imageType: image?.type ?? 'image/png',
      image: image == null
          ? null
          : (await image.arrayBuffer().toDart).toDart.asUint8List(),
      data: raw,
    );
  }
}
