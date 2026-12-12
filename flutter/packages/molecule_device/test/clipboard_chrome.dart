import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/src/clipboard.dart';
import 'package:molecule_device/web_clipboard.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Browser clipboard encodes and decodes real multi-format ClipboardItems without changing the user clipboard', () async {
    var items = <web.ClipboardItem>[].toJS;
    final api = JSObject();
    api['write'] = ((JSArray<web.ClipboardItem> incoming) {
      items = incoming;
      return Future<JSAny?>.value(null).toJS;
    }).toJS;
    api['read'] = (() => Future.value(items).toJS).toJS;
    final cb = WebClipboard(
      clipboard: api as web.Clipboard,
      legacyCopyFallback: false,
    );
    expect(cb.capabilities.canWriteImage, isTrue);
    await cb.write(
      ClipboardContent(
        html: '<b>hello</b>',
        image: Uint8List.fromList([0, 1, 2]),
      ),
    );
    expect(await cb.getAvailableTypes(), {
      'text/plain',
      'text/html',
      'image/png',
    });
    expect((await cb.read()).text, 'hello');
    expect(await cb.readHtml(), '<b>hello</b>');
    expect((await cb.readImage())!.data!.contentAsBytes(), [0, 1, 2]);
    expect((await cb.read(preferredTypes: {'text/html'})).image, isNull);
  });
}
