import 'dart:js_interop';
import 'dart:js_interop_unsafe';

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
    return ClipboardCapabilities(
      canRead: _has('readText'),
      canWrite: _has('writeText') || legacyCopyFallback,
      canReadHtml: rich && _has('read'),
      canReadImage: rich && _has('read'),
      canWriteImage: rich && _has('write'),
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
      final area = web.HTMLTextAreaElement()
        ..value = text
        ..readOnly = true;
      final previous = web.document.activeElement;
      web.document.body!.append(area);
      try {
        area.select();
        if (web.document.execCommand('copy')) return;
      } finally {
        area.remove();
        if (previous != null && previous.isA<web.HTMLElement>())
          (previous as web.HTMLElement).focus();
      }
    }
    throw UnsupportedError('Clipboard unavailable');
  }

  @override
  Future<void> write(ClipboardContent content) async {
    if ((content.image == null && content.html == null) ||
        !capabilities.canWriteImage) {
      if (content.image != null && content.plain.isEmpty)
        throw UnsupportedError('Image clipboard unavailable');
      return writeText(content.plain);
    }
    final parts = JSObject();
    void add(String mime, JSAny data) {
      parts[mime] = web.Blob([data].toJS, web.BlobPropertyBag(type: mime));
    }

    if (content.text != null || content.html != null || content.url != null)
      add('text/plain', content.plain.toJS);
    if (content.html != null) add('text/html', content.html!.toJS);
    if (content.image != null) {
      if (!content.imageType.startsWith('image/'))
        throw ArgumentError.value(content.imageType);
      add(content.imageType, content.image!.toJS);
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
    if (!capabilities.canRead)
      throw UnsupportedError('Clipboard reading unavailable');
    return (await _clipboard!.readText().toDart).toDart;
  }

  @override
  Future<ClipboardContent> read({Set<String>? preferredTypes}) async {
    String? text, html;
    web.Blob? image;
    for (final item in await _items()) {
      for (final mime in item.types.toDart) {
        final type = mime.toDart;
        if (preferredTypes != null && !preferredTypes.contains(type)) continue;
        if (type == 'text/plain')
          text ??=
              (await (await item.getType(type).toDart).text().toDart).toDart;
        if (type == 'text/html')
          html ??=
              (await (await item.getType(type).toDart).text().toDart).toDart;
        if (type.startsWith('image/'))
          image ??= await item.getType(type).toDart;
      }
    }
    if (text == null &&
        html == null &&
        image == null &&
        capabilities.canRead &&
        (preferredTypes == null || preferredTypes.contains('text/plain')))
      text = await readText();
    return ClipboardContent(
      text: text,
      html: html,
      imageType: image?.type ?? 'image/png',
      image: image == null
          ? null
          : (await image.arrayBuffer().toDart).toDart.asUint8List(),
    );
  }
}
