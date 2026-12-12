import 'package:flutter/foundation.dart' show ValueChanged, VoidCallback;

/// Configuration defaults for `@molecule/app-gallery-photoswipe`.
class PhotoSwipeConfig {
  const PhotoSwipeConfig({this.zoomable = true, this.showCounter = true});
  final bool zoomable;
  final bool showCounter;
}

/// URL-based slide item matching PhotoSwipe's `SlideData` contract.
class PhotoSwipeSlide {
  const PhotoSwipeSlide({
    required this.src,
    required this.width,
    required this.height,
    this.thumbnail,
    this.alt,
    this.caption,
  });
  final String src;
  final int width, height;
  final String? thumbnail, alt, caption;

  Map<String, Object> toSlideData() => {
    'src': src,
    'width': width,
    'height': height,
    if (alt != null) 'alt': alt!,
    if (thumbnail != null) 'msrc': thumbnail!,
    if (caption != null) 'caption': caption!,
  };
}

class PhotoSwipeOptions {
  const PhotoSwipeOptions({
    required this.items,
    this.startIndex = 0,
    this.zoomable,
    this.showCounter,
    this.onClose,
    this.onIndexChange,
  });
  final List<PhotoSwipeSlide> items;
  final int startIndex;
  final bool? zoomable;
  final bool? showCounter;
  final VoidCallback? onClose;
  final ValueChanged<int>? onIndexChange;
}

/// Builds PhotoSwipe v5 constructor options applying per-gallery override precedence.
Map<String, Object> buildPhotoSwipeOptions(
  PhotoSwipeOptions options, {
  PhotoSwipeConfig config = const PhotoSwipeConfig(),
  int? index,
}) {
  final clamped = options.items.isEmpty
      ? 0
      : (index ?? options.startIndex).clamp(0, options.items.length - 1);
  return {
    'dataSource': [for (final item in options.items) item.toSlideData()],
    'index': clamped,
    'zoom': options.zoomable ?? config.zoomable,
    'counter': options.showCounter ?? config.showCounter,
  };
}

/// Pure-Dart closed-state index controller shared with the browser PhotoSwipe adapter.
class PhotoSwipeStateController {
  PhotoSwipeStateController(
    this.options, {
    this.config = const PhotoSwipeConfig(),
  }) : _index = options.items.isEmpty
           ? 0
           : options.startIndex.clamp(0, options.items.length - 1);

  final PhotoSwipeOptions options;
  final PhotoSwipeConfig config;
  int _index;
  bool _open = false;

  int get currentIndex => _index;
  bool get isOpen => _open;

  void markOpen([int? index]) {
    _open = true;
    if (index != null) setIndex(index);
  }

  void setIndex(int index) {
    if (options.items.isEmpty) return;
    final clamped = index.clamp(0, options.items.length - 1);
    if (clamped == _index) return;
    _index = clamped;
    options.onIndexChange?.call(clamped);
  }

  void next() {
    if (options.items.isEmpty) return;
    setIndex(_index + 1);
  }

  void previous() {
    if (options.items.isEmpty) return;
    setIndex(_index - 1);
  }

  void markClosed() {
    _open = false;
    options.onClose?.call();
  }
}
