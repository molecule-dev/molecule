import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

import 'src/crop.dart';
import 'src/cropperjs.dart';

@JS('Cropper')
extension type _CropperHandle._(JSObject _) implements JSObject {
  external _CropperHandle(web.HTMLImageElement image, JSObject options);
  external web.HTMLCanvasElement getCroppedCanvas([JSObject options]);
  external JSObject getData([bool rounded]);
  external void setData(JSObject data);
  external void reset();
  external void rotate(num degrees);
  external void zoom(num ratio);
  external void destroy();
}

/// Real Cropper.js v1 browser provider (`name == 'cropperjs'`).
class CropperJsWebProvider {
  const CropperJsWebProvider([this.config = const CropperJsConfig()]);
  final CropperJsConfig config;
  String get name => 'cropperjs';

  CropperJsWebInstance createCropper(
    String src, {
    CropOptions options = const CropOptions(),
    web.HTMLElement? container,
  }) => CropperJsWebInstance._(
    src: src,
    options: options,
    config: config,
    container: container,
  );
}

class CropperJsWebInstance {
  CropperJsWebInstance._({
    required String src,
    required this.options,
    required CropperJsConfig config,
    web.HTMLElement? container,
  }) {
    _host =
        container ??
        (web.HTMLDivElement()
          ..style.width = '200px'
          ..style.height = '200px');
    _ownsHost = container == null;
    if (_ownsHost) web.document.body!.appendChild(_host);
    _image = web.HTMLImageElement()..src = src;
    _host.appendChild(_image);
    final rawOpts = toCropperJsOptions(options, config: config);
    final jsOpts = rawOpts.jsify() as JSObject;
    jsOpts['ready'] = (() {
      if (!_ready.isCompleted) _ready.complete();
    }).toJS;
    _handle = _CropperHandle(_image, jsOpts);
  }

  final CropOptions options;
  late final web.HTMLElement _host;
  late final bool _ownsHost;
  late final web.HTMLImageElement _image;
  late final _CropperHandle _handle;
  final _ready = Completer<void>();

  Future<void> get ready => _ready.future;

  web.HTMLCanvasElement getCroppedCanvas([CropperCanvasOptions? output]) {
    final opts = toGetCroppedCanvasOptions(
      output ?? const CropperCanvasOptions(),
    );
    return _handle.getCroppedCanvas(opts.jsify() as JSObject);
  }

  Map<String, double> getCropData() {
    final data = _handle.getData();
    double read(String key) => (data[key] as JSNumber?)?.toDartDouble ?? 0;
    return {
      'x': read('x'),
      'y': read('y'),
      'width': read('width'),
      'height': read('height'),
      'rotate': read('rotate'),
      'scaleX': read('scaleX'),
      'scaleY': read('scaleY'),
    };
  }

  void setCropData(Map<String, num> data) {
    _handle.setData(data.jsify() as JSObject);
  }

  void reset() => _handle.reset();
  void rotate(num degrees) => _handle.rotate(degrees);
  void zoom(num ratio) => _handle.zoom(ratio);

  void destroy() {
    _handle.destroy();
    _image.remove();
    if (_ownsHost) _host.remove();
  }
}
