import 'dart:math' show pi;
import 'dart:async';
import 'dart:js_interop';
import 'dart:ui' show Rect;

import 'package:molecule_core/molecule_core.dart';
import 'package:web/web.dart' as web;

import 'src/crop.dart';

@JS('Cropper')
extension type _Cropper._(JSObject _) implements JSObject {
  external _Cropper(web.HTMLImageElement image, JSObject options);
  external _Data getData();
  external void setData(JSObject data);
  external web.HTMLCanvasElement getCroppedCanvas(JSObject options);
  external void reset();
  external void zoom(double ratio);
  external void rotate(double degrees);
  external void destroy();
}

extension type _Data._(JSObject _) implements JSObject {
  external double get x;
  external double get y;
  external double get width;
  external double get height;
  external double get scaleX;
  external double get scaleY;
  external double get rotate;
}

/// Browser DOM cropper, for embedding with HtmlElementView. Load Cropper.js
/// v1 and its stylesheet in the host document before creating an instance.
const browserCropBond = Bond<BrowserImageCrop>('image-crop-dom');

abstract interface class BrowserImageCrop {
  Future<BrowserCropper> createCropper(
    web.HTMLElement host,
    String src, {
    CropOptions options,
  });
}

class CropperJs implements BrowserImageCrop {
  const CropperJs({
    this.viewMode = 1,
    this.background = true,
    this.timeout = const Duration(seconds: 15),
  });
  final int viewMode;
  final bool background;
  final Duration timeout;
  @override
  Future<BrowserCropper> createCropper(
    web.HTMLElement host,
    String src, {
    CropOptions options = const CropOptions(),
  }) async {
    if (!host.isConnected || src.isEmpty)
      throw ArgumentError('Provide a mounted image host and source');
    if (viewMode < 0 || viewMode > 3) throw RangeError.range(viewMode, 0, 3);
    final image = web.HTMLImageElement()..alt = '';
    final ready = Completer<void>();
    final errors = image.onError.listen((_) {
      if (!ready.isCompleted)
        ready.completeError(const FormatException('Image failed to load'));
    });
    _Cropper? engine;
    try {
      image.src = src;
      host.appendChild(image);
      engine = _Cropper(
        image,
        {
              'viewMode': viewMode,
              'background': background,
              'guides': options.guides,
              'autoCrop': true,
              if (options.circular || options.aspectRatio != null)
                'aspectRatio': options.circular ? 1 : options.aspectRatio,
              'minCropBoxWidth': options.minWidth,
              'minCropBoxHeight': options.minHeight,
              'ready': (() {
                if (!ready.isCompleted) ready.complete();
              }).toJS,
            }.jsify()
            as JSObject,
      );
      await ready.future.timeout(timeout);
      return BrowserCropper._(image, engine, options);
    } catch (_) {
      engine?.destroy();
      image.remove();
      rethrow;
    } finally {
      await errors.cancel();
    }
  }
}

class BrowserCropper {
  BrowserCropper._(this._image, this._engine, this.options);
  final web.HTMLImageElement _image;
  _Cropper? _engine;
  final CropOptions options;
  _Cropper get _active => _engine ?? (throw StateError('Cropper destroyed'));
  CropData getCropData() {
    final d = _active.getData();
    return CropData(
      Rect.fromLTWH(d.x, d.y, d.width, d.height),
      rotate: d.rotate,
      scaleX: d.scaleX,
      scaleY: d.scaleY,
    );
  }

  void setCropData(CropData data) {
    if (!data.rect.isFinite ||
        data.rect.isEmpty ||
        !data.rotate.isFinite ||
        !data.scaleX.isFinite ||
        !data.scaleY.isFinite ||
        data.scaleX == 0 ||
        data.scaleY == 0)
      throw ArgumentError('Invalid crop data');
    _active.setData(
      {
            'x': data.rect.left,
            'y': data.rect.top,
            'width': data.rect.width,
            'height': data.rect.height,
            'rotate': data.rotate,
            'scaleX': data.scaleX,
            'scaleY': data.scaleY,
          }.jsify()
          as JSObject,
    );
  }

  void rotate(double degrees) => _active.rotate(degrees);
  void zoom(double ratio) => _active.zoom(ratio);
  void reset() => _active.reset();
  web.HTMLCanvasElement getCroppedCanvas({
    int? width,
    int? height,
    String? fillColor,
  }) {
    if ((width ?? 1) < 1 || (height ?? 1) < 1)
      throw ArgumentError('Invalid output dimensions');
    // Cropper defaults the missing side to the downscaled source size.
    // Infer it from the selected region before applying export limits.
    final ratio = getCropData().rect.size.aspectRatio;
    if (width != null && height == null)
      height = (width / ratio).round().clamp(1, 0x7fffffff);
    if (height != null && width == null)
      width = (height * ratio).round().clamp(1, 0x7fffffff);
    final canvas = _active.getCroppedCanvas(
      {
            if (width != null) 'width': width,
            if (height != null) 'height': height,
            if (fillColor != null) 'fillColor': fillColor,
            'minWidth': options.minWidth,
            'minHeight': options.minHeight,
            if (options.maxWidth.isFinite) 'maxWidth': options.maxWidth,
            if (options.maxHeight.isFinite) 'maxHeight': options.maxHeight,
          }.jsify()
          as JSObject,
    );
    if (options.circular) {
      final context = canvas.getContext('2d') as web.CanvasRenderingContext2D;
      context.save();
      context.globalCompositeOperation = 'destination-in';
      context.beginPath();
      context.arc(
        canvas.width / 2,
        canvas.height / 2,
        canvas.width / 2,
        0,
        2 * pi,
      );
      context.fill();
      context.restore();
    }
    return canvas;
  }

  void destroy() {
    _engine?.destroy();
    _engine = null;
    _image.remove();
  }
}
