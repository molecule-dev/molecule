import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';

import 'package:flutter/widgets.dart';

import 'src/gallery.dart';

@JS('PhotoSwipe')
extension type _PhotoSwipe._(JSObject _) implements JSObject {
  external _PhotoSwipe(JSObject options);
  external void on(String event, JSFunction listener);
  external bool init();
  external void close();
  external int get currIndex;
  external void goTo(int index);
  external void next();
  external void prev();
}

/// Load PhotoSwipe 5 and its stylesheet in the web entry point. Supply a
/// resolver for asset bundles, protected images or non-PNG memory images.
class PhotoSwipeGallery implements GalleryProvider {
  const PhotoSwipeGallery({
    this.resolve,
    this.animate = true,
    this.zoomable = true,
    this.showCounter = true,
  });
  final String Function(ImageProvider)? resolve;
  final bool animate, zoomable, showCounter;
  String _url(ImageProvider image) =>
      resolve?.call(image) ??
      switch (image) {
        NetworkImage(:final url, :final headers)
            when headers == null || headers.isEmpty =>
          url,
        MemoryImage(:final bytes) =>
          'data:image/png;base64,${base64Encode(bytes)}',
        _ => throw UnsupportedError(
          'Provide an image URL resolver for ${image.runtimeType}',
        ),
      };
  @override
  GalleryInstance createGallery(BuildContext context, GalleryOptions options) =>
      create(options);
  PhotoSwipeInstance create(GalleryOptions options) =>
      PhotoSwipeInstance(options, this);
}

class PhotoSwipeInstance implements GalleryInstance {
  PhotoSwipeInstance(this.options, this.provider)
    : _index = options.items.isEmpty
          ? 0
          : options.startIndex.clamp(0, options.items.length - 1);
  @override
  final GalleryOptions options;
  final PhotoSwipeGallery provider;
  int _index;
  _PhotoSwipe? _active;
  Completer<void>? _teardown;

  /// The close event precedes DOM removal, even when animations are disabled.
  Future<void> get whenClosed => _teardown?.future ?? Future.value();
  @override
  int getCurrentIndex() => _active?.currIndex ?? _index;
  void _update(int i) {
    if (_index == i) return;
    _index = i;
    options.onIndexChange?.call(i);
  }

  @override
  void goTo(int index) {
    if (index < 0 || index >= options.items.length) return;
    if (_active case final active?) {
      active.goTo(index);
    } else {
      _update(index);
    }
  }

  @override
  void next() {
    if (_active case final active?) {
      active.next();
    } else {
      goTo(_index + 1);
    }
  }

  @override
  void previous() {
    if (_active case final active?) {
      active.prev();
    } else {
      goTo(_index - 1);
    }
  }

  @override
  void close() {
    if (_active case final active?) {
      active.close();
    } else {
      options.onClose?.call();
    }
  }

  @override
  void open([int? index]) {
    if (options.items.isEmpty) return;
    if (index != null) goTo(index);
    if (_active != null) return;
    final view = _PhotoSwipe(
      {
            'dataSource': [
              for (final item in options.items)
                {
                  'src': provider._url(item.src),
                  'width': item.width,
                  'height': item.height,
                  'alt': item.alt ?? '',
                  if (item.thumbnail case final thumb?)
                    'msrc': provider._url(thumb),
                  if (item.caption case Text(:final data)) 'caption': data,
                },
            ],
            'index': _index,
            'counter': options.counterOverride ?? provider.showCounter,
            'zoom': options.zoomOverride ?? provider.zoomable,
            if (!provider.animate) 'showHideAnimationType': 'none',
          }.jsify()
          as JSObject,
    );
    view.on(
      'change',
      (() {
        _update(view.currIndex);
      }).toJS,
    );
    view.on(
      'close',
      (() {
        options.onClose?.call();
      }).toJS,
    );
    view.on(
      'destroy',
      (() {
        _active = null;
        _teardown?.complete();
        _teardown = null;
      }).toJS,
    );
    _teardown = Completer<void>();
    _active = view;
    try {
      if (!view.init()) throw StateError('PhotoSwipe did not initialize');
    } catch (_) {
      _teardown?.complete();
      _teardown = null;
      _active = null;
      rethrow;
    }
  }
}
