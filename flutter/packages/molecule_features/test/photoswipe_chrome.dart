import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/src/gallery.dart';
import 'package:molecule_features/web_photoswipe.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const origin = String.fromEnvironment('PHOTO_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$origin/photo.js';
    final styles = web.HTMLLinkElement()
      ..rel = 'stylesheet'
      ..href = '$origin/photo.css';
    final loaded = Future.wait([script.onLoad.first, styles.onLoad.first]);
    web.document.head!
      ..appendChild(styles)
      ..appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
  });
  final image = MemoryImage(
    base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ),
  );
  final items = [
    for (var i = 0; i < 3; i++)
      GalleryItem(
        src: image,
        thumbnail: image,
        width: 200,
        height: 200,
        alt: 'Photo $i',
      ),
  ];
  const provider = PhotoSwipeGallery(animate: false, showCounter: false);
  test(
    'PhotoSwipe tracks browser actions, bounds, reuse, teardown and reopening',
    () async {
      var closed = 0;
      final changes = <int>[];
      final g = provider.create(
        GalleryOptions(
          items: items,
          startIndex: 1,
          showCounter: true,
          onClose: () => closed++,
          onIndexChange: changes.add,
        ),
      );
      g.next();
      g.next();
      g.goTo(-1);
      expect(g.getCurrentIndex(), 2);
      g.previous();
      g.open();
      expect(web.document.querySelector('.pswp__counter'), isNotNull);
      g.open(2);
      expect(web.document.querySelectorAll('.pswp').length, 1);
      expect(g.getCurrentIndex(), 2);
      g.next();
      expect(g.getCurrentIndex(), 0);
      (web.document.querySelector('.pswp__button--arrow--next')!
              as web.HTMLElement)
          .click();
      expect(g.getCurrentIndex(), 1);
      expect(changes, [2, 1, 2, 0, 1]);
      g.close();
      expect(closed, 1);
      await g.whenClosed.timeout(const Duration(seconds: 3));
      expect(web.document.querySelector('.pswp'), isNull);
      g.open(999);
      expect(g.getCurrentIndex(), 1);
      (web.document.querySelector('.pswp__button--close')! as web.HTMLElement)
          .click();
      expect(closed, 2);
      await g.whenClosed.timeout(const Duration(seconds: 3));
      expect(web.document.querySelector('.pswp'), isNull);
    },
  );
  test('PhotoSwipe omits hidden controls and handles empty or never-opened galleries', () async {
    var closed = 0;
    final empty = provider.create(
      GalleryOptions(items: [], onClose: () => closed++),
    );
    empty.open();
    expect(web.document.querySelector('.pswp'), isNull);
    empty.close();
    expect(closed, 1);
    final g = provider.create(GalleryOptions(items: items, zoomable: false));
    g.open();
    expect(web.document.querySelector('.pswp__counter'), isNull);
    expect(web.document.querySelector('.pswp__button--zoom'), isNull);
    g.close();
    await g.whenClosed.timeout(const Duration(seconds: 3));
    expect(web.document.querySelector('.pswp'), isNull);
  });
}
