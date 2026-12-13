import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  test('PhotoSwipe option builder maps SlideData and enforces per-gallery override precedence', () {
    final options = PhotoSwipeOptions(
      items: const [
        PhotoSwipeSlide(
          src: 'https://example.org/1.jpg',
          width: 1200,
          height: 800,
          thumbnail: 'https://example.org/1-thumb.jpg',
          alt: 'First',
          caption: 'First caption',
        ),
        PhotoSwipeSlide(
          src: 'https://example.org/2.jpg',
          width: 800,
          height: 600,
        ),
      ],
      startIndex: 1,
      zoomable: false,
    );
    final built = buildPhotoSwipeOptions(
      options,
      config: const PhotoSwipeConfig(zoomable: true, showCounter: false),
    );
    expect(built['index'], 1);
    expect(built['zoom'], isFalse);
    expect(built['counter'], isFalse);
    final slides = built['dataSource'] as List<Map<String, Object>>;
    expect(slides.first['msrc'], 'https://example.org/1-thumb.jpg');
    expect(slides.first['caption'], 'First caption');
    expect(slides.last.containsKey('msrc'), isFalse);
  });

  test('PhotoSwipeStateController clamps navigation and notifies index and close listeners', () {
    final indices = <int>[];
    var closed = 0;
    final ctrl = PhotoSwipeStateController(
      PhotoSwipeOptions(
        items: const [
          PhotoSwipeSlide(src: 'a.jpg', width: 100, height: 100),
          PhotoSwipeSlide(src: 'b.jpg', width: 100, height: 100),
        ],
        onIndexChange: indices.add,
        onClose: () => closed++,
      ),
    );
    expect(ctrl.isOpen, isFalse);
    expect(ctrl.currentIndex, 0);
    ctrl.next();
    expect(ctrl.currentIndex, 1);
    ctrl.next();
    expect(ctrl.currentIndex, 1);
    ctrl.previous();
    expect(ctrl.currentIndex, 0);
    ctrl.markOpen(1);
    expect(ctrl.isOpen, isTrue);
    expect(ctrl.currentIndex, 1);
    ctrl.markClosed();
    expect(ctrl.isOpen, isFalse);
    expect(closed, 1);
    expect(indices, [1, 0, 1]);
  });
}
