import 'dart:convert';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:image/image.dart' as codec;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

double _finite(double n, [double fallback = 0]) => n.isFinite ? n : fallback;
double _unit(double n) => _finite(n).clamp(0, 1);

class ImageCanvasFilters {
  const ImageCanvasFilters({
    this.brightness = 1,
    this.contrast = 1,
    this.saturation = 1,
    this.hue = 0,
    this.sepia = 0,
    this.grayscale = 0,
    this.blur = 0,
    this.sharpen = 0,
  });
  final double brightness,
      contrast,
      saturation,
      hue,
      sepia,
      grayscale,
      blur,
      sharpen;
  Widget apply(Widget child) {
    void matrix(List<double> rgb, [double shift = 0]) {
      child = ColorFiltered(
        colorFilter: ColorFilter.matrix([
          for (var i = 0; i < 9; i += 3) ...[
            ...rgb.sublist(i, i + 3),
            0,
            shift,
          ],
          0,
          0,
          0,
          1,
          0,
        ]),
        child: child,
      );
    }

    void scale(double value, {bool centered = false}) {
      final s = math.max(0.0, _finite(value, 1));
      if (s != 1)
        matrix([s, 0, 0, 0, s, 0, 0, 0, s], centered ? 127.5 * (1 - s) : 0);
    }

    void mix(double amount, List<double> target) {
      if (amount != 0)
        matrix([
          for (var i = 0; i < 9; i++)
            target[i] * amount + (i % 4 == 0 ? 1 - amount : 0),
        ]);
    }

    scale(brightness);
    scale(contrast, centered: true);
    mix(1 - math.max(0.0, _finite(saturation, 1)), [
      for (var i = 0; i < 3; i++) ...[.213, .715, .072],
    ]);
    final angle = (_finite(hue) % 360) * math.pi / 180;
    if (angle != 0) {
      final c = math.cos(angle), s = math.sin(angle);
      matrix([
        .213 + .787 * c - .213 * s,
        .715 - .715 * c - .715 * s,
        .072 - .072 * c + .928 * s,
        .213 - .213 * c + .143 * s,
        .715 + .285 * c + .140 * s,
        .072 - .072 * c - .283 * s,
        .213 - .213 * c - .787 * s,
        .715 - .715 * c + .715 * s,
        .072 + .928 * c + .072 * s,
      ]);
    }
    mix(_unit(sepia), [.393, .769, .189, .349, .686, .168, .272, .534, .131]);
    mix(_unit(grayscale), [
      for (var i = 0; i < 3; i++) ...[.2126, .7152, .0722],
    ]);
    if (_finite(blur) > 0)
      child = ImageFiltered(
        imageFilter: ui.ImageFilter.blur(sigmaX: blur, sigmaY: blur),
        child: child,
      );
    scale(1 + .5 * _unit(sharpen), centered: true);
    return child;
  }
}

class ImageCanvasView {
  const ImageCanvasView({double zoom = 1, Offset pan = Offset.zero})
    : _zoom = zoom,
      _pan = pan;
  final double _zoom;
  final Offset _pan;
  double get zoom => _finite(_zoom) > 0 ? _zoom : 1;
  Offset get pan => Offset(_finite(_pan.dx), _finite(_pan.dy));
  Offset toImage(Offset position, Size canvas, Size image) =>
      (position - canvas.center(Offset.zero) - pan) / zoom +
      image.center(Offset.zero);
  ImageCanvasView drag(Offset delta, Size canvas, Size image) {
    final limit =
        canvas.center(Offset.zero) + image.center(Offset.zero) * (zoom / 2);
    final p = pan + delta;
    return ImageCanvasView(
      zoom: zoom,
      pan: Offset(
        p.dx.clamp(-limit.dx, limit.dx),
        p.dy.clamp(-limit.dy, limit.dy),
      ),
    );
  }

  ImageCanvasView scale(double factor) =>
      ImageCanvasView(zoom: (zoom * factor).clamp(.05, 32), pan: pan);
}

/// Use a GlobalKey<ImageCanvasState> to export the last painted frame.
class ImageCanvas extends StatefulWidget {
  const ImageCanvas({
    super.key,
    required this.source,
    this.filters = const ImageCanvasFilters(),
    this.view = const ImageCanvasView(),
    this.onChange,
    this.size = const Size.square(512),
  });
  final ImageProvider source;
  final ImageCanvasFilters filters;
  final ImageCanvasView view;
  final ValueChanged<ImageCanvasView>? onChange;
  final Size size;
  @override
  ImageCanvasState createState() => ImageCanvasState();
}

class ImageCanvasState extends State<ImageCanvas> {
  final _key = GlobalKey();
  ImageStream? _stream;
  ImageInfo? _info;
  bool _error = false;
  late final _listener = ImageStreamListener(
    (info, _) {
      final previous = _info;
      setState(() {
        _info = info;
        _error = false;
      });
      if (previous != null)
        WidgetsBinding.instance.addPostFrameCallback((_) {
          previous.dispose();
        });
    },
    onError: (Object error, StackTrace? trace) {
      setState(() {
        _error = true;
      });
    },
  );
  void _resolve() {
    final stream = widget.source.resolve(
      createLocalImageConfiguration(context),
    );
    if (stream.key == _stream?.key) return;
    _stream?.removeListener(_listener);
    _info?.dispose();
    _info = null;
    _error = false;
    _stream = stream..addListener(_listener);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _resolve();
  }

  @override
  void didUpdateWidget(ImageCanvas old) {
    super.didUpdateWidget(old);
    if (old.source != widget.source) _resolve();
  }

  @override
  void dispose() {
    _stream?.removeListener(_listener);
    _info?.dispose();
    super.dispose();
  }

  Future<String> toDataURL([
    String type = 'image/png',
    double quality = .92,
  ]) async {
    final layer = _key.currentContext?.findRenderObject();
    if (layer is! RenderRepaintBoundary) return '';
    final image = await layer.toImage();
    try {
      final bytes = (await image.toByteData(format: ui.ImageByteFormat.png))!
          .buffer
          .asUint8List();
      if (type != 'image/jpeg' && type != 'image/webp')
        return 'data:image/png;base64,${base64Encode(bytes)}';
      final pixels = codec.decodePng(bytes)!;
      pixels.backgroundColor = codec.ColorRgb8(
        0,
        0,
        0,
      ); // Canvas JPEG flattens transparency onto black.
      final q = (_unit(quality) * 100).round();
      final data = type == 'image/jpeg'
          ? codec.encodeJpg(pixels, quality: q)
          : codec.encodeWebP(pixels, quality: q, lossless: false);
      return 'data:$type;base64,${base64Encode(data)}';
    } finally {
      image.dispose();
    }
  }

  late ImageCanvasView _base;
  late Offset _start;
  @override
  Widget build(BuildContext context) {
    final image = _info?.image, view = widget.view;
    return SizedBox.fromSize(
      size: widget.size,
      child: LayoutBuilder(
        builder: (context, constraints) {
          if (_error)
            return Center(
              child: Text(
                t('imageCanvas.error', defaultValue: 'Image failed to load.'),
              ),
            );
          if (image == null)
            return Center(
              child: CircularProgressIndicator(
                semanticsLabel: t(
                  'imageCanvas.loading',
                  defaultValue: 'Loading image…',
                ),
              ),
            );
          final size = Size(image.width.toDouble(), image.height.toDouble());
          void scale(double factor) =>
              widget.onChange?.call(view.scale(factor));
          return Semantics(
            label: t('imageCanvas.aria.region', defaultValue: 'Image canvas'),
            hint: t(
              'imageCanvas.aria.canvas',
              defaultValue: 'Drag to pan, scroll to zoom',
            ),
            onIncrease: () => scale(1.1),
            onDecrease: () => scale(1 / 1.1),
            child: Listener(
              onPointerSignal: (event) {
                if (event is PointerScrollEvent && event.scrollDelta.dy != 0)
                  GestureBinding.instance.pointerSignalResolver.register(
                    event,
                    (_) => scale(event.scrollDelta.dy < 0 ? 1.1 : 1 / 1.1),
                  );
              },
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onScaleStart: (e) {
                  _base = view;
                  _start = e.localFocalPoint;
                },
                onScaleUpdate: (e) => widget.onChange?.call(
                  _base
                      .scale(e.scale)
                      .drag(
                        e.localFocalPoint - _start,
                        constraints.biggest,
                        size,
                      ),
                ),
                child: RepaintBoundary(
                  key: _key,
                  child: ClipRect(
                    child: widget.filters.apply(
                      OverflowBox(
                        minWidth: 0,
                        minHeight: 0,
                        maxWidth: double.infinity,
                        maxHeight: double.infinity,
                        child: Transform.translate(
                          offset: view.pan,
                          child: RawImage(
                            image: image,
                            width: size.width * view.zoom,
                            height: size.height * view.zoom,
                            fit: BoxFit.fill,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}
