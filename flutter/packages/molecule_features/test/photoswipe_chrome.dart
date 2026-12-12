import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:molecule_features/web_photoswipe.dart';
import 'package:web/web.dart' as web;

const _png1x1 =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('WEB_BONDS_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/photoswipe.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
    script.remove();
  });

  test('PhotoSwipe v5 opens a real lightbox, navigates slides and notifies close in Chrome', () async {
    var closes = 0;
    final closed = Completer<void>();
    final changes = <int>[];
    const provider = PhotoSwipeWebProvider(PhotoSwipeConfig(showCounter: true));
    expect(provider.name, 'photoswipe');

    final gallery = provider.createGallery(
      PhotoSwipeOptions(
        items: const [
          PhotoSwipeSlide(src: _png1x1, width: 100, height: 100, alt: 'One'),
          PhotoSwipeSlide(src: _png1x1, width: 100, height: 100, alt: 'Two'),
          PhotoSwipeSlide(src: _png1x1, width: 100, height: 100, alt: 'Three'),
        ],
        onClose: () {
          closes++;
          if (!closed.isCompleted) closed.complete();
        },
        onIndexChange: changes.add,
      ),
    );

    expect(gallery.getCurrentIndex(), 0);
    gallery.next();
    expect(gallery.getCurrentIndex(), 1);
    gallery.open();
    expect(gallery.isOpen, isTrue);
    expect(web.document.querySelector('.pswp'), isNotNull);
    expect(gallery.getCurrentIndex(), 1);

    gallery.goTo(2);
    expect(gallery.getCurrentIndex(), 2);
    gallery.previous();
    expect(gallery.getCurrentIndex(), 1);
    gallery.open(0);
    expect(gallery.getCurrentIndex(), 0);

    gallery.close();
    await closed.future.timeout(const Duration(seconds: 5));
    expect(closes, greaterThanOrEqualTo(1));
  });
}
