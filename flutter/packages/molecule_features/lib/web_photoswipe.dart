import 'dart:js_interop';

import 'src/photoswipe.dart';

@JS('PhotoSwipe')
extension type _PhotoSwipeHandle._(JSObject _) implements JSObject {
  external _PhotoSwipeHandle(JSObject options);
  external void init();
  external void close();
  external void next();
  external void prev();
  external void goTo(int index);
  external int get currIndex;
  external void on(String event, JSFunction handler);
}

/// Real PhotoSwipe v5 browser gallery provider (`name == 'photoswipe'`).
class PhotoSwipeWebProvider {
  const PhotoSwipeWebProvider([this.config = const PhotoSwipeConfig()]);
  final PhotoSwipeConfig config;
  String get name => 'photoswipe';

  PhotoSwipeWebGallery createGallery(PhotoSwipeOptions options) =>
      PhotoSwipeWebGallery(options, config: config);
}

/// Live browser PhotoSwipe v5 instance delegating open/close/next/previous/goTo.
class PhotoSwipeWebGallery {
  PhotoSwipeWebGallery(this.options, {this.config = const PhotoSwipeConfig()})
    : _currentIndex = options.items.isEmpty
          ? 0
          : options.startIndex.clamp(0, options.items.length - 1);

  final PhotoSwipeOptions options;
  final PhotoSwipeConfig config;
  int _currentIndex;
  _PhotoSwipeHandle? _pswp;
  bool _opened = false;
  bool _pendingClose = false;

  bool get isOpen => _pswp != null;

  bool _isValidIndex(int index) => index >= 0 && index < options.items.length;

  void open([int? index]) {
    final startIndex = index != null && _isValidIndex(index)
        ? index
        : _currentIndex;
    _currentIndex = startIndex;

    if (_pswp != null) {
      _pswp!.goTo(startIndex);
      return;
    }

    final opts =
        buildPhotoSwipeOptions(
              options,
              config: config,
              index: startIndex,
            ).jsify()
            as JSObject;
    final instance = _PhotoSwipeHandle(opts);
    _opened = false;
    _pendingClose = false;
    instance.on(
      'openingAnimationEnd',
      (() {
        _opened = true;
        if (_pendingClose && _pswp == instance) {
          _pendingClose = false;
          instance.close();
        }
      }).toJS,
    );
    instance.on(
      'change',
      (() {
        final next = instance.currIndex;
        if (next != _currentIndex) {
          _currentIndex = next;
          options.onIndexChange?.call(next);
        }
      }).toJS,
    );
    instance.on(
      'close',
      (() {
        options.onClose?.call();
      }).toJS,
    );
    instance.on(
      'destroy',
      (() {
        _pswp = null;
        _opened = false;
        _pendingClose = false;
      }).toJS,
    );
    _pswp = instance;
    instance.init();
  }

  void close() {
    if (_pswp != null) {
      if (!_opened) {
        _pendingClose = true;
      }
      _pswp!.close();
      return;
    }
    options.onClose?.call();
  }

  void next() {
    if (_pswp != null) {
      _pswp!.next();
      return;
    }
    if (_currentIndex < options.items.length - 1) {
      _currentIndex++;
      options.onIndexChange?.call(_currentIndex);
    }
  }

  void previous() {
    if (_pswp != null) {
      _pswp!.prev();
      return;
    }
    if (_currentIndex > 0) {
      _currentIndex--;
      options.onIndexChange?.call(_currentIndex);
    }
  }

  void goTo(int index) {
    if (!_isValidIndex(index)) return;
    _currentIndex = index;
    _pswp?.goTo(index);
  }

  int getCurrentIndex() => _pswp?.currIndex ?? _currentIndex;
}
