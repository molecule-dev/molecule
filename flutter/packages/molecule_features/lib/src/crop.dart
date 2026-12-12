import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

const imageCropBond = Bond<ImageCropProvider>('image-crop');

class CropData {
  const CropData(
    this.rect, {
    this.rotate = 0,
    this.scaleX = 1,
    this.scaleY = 1,
  });
  final Rect rect;
  final double rotate, scaleX, scaleY;
}

class CropOptions {
  const CropOptions({
    this.aspectRatio,
    this.minWidth = 1,
    this.minHeight = 1,
    this.maxWidth = double.infinity,
    this.maxHeight = double.infinity,
    this.circular = false,
    this.guides = true,
  });
  final double? aspectRatio;
  final double minWidth, minHeight, maxWidth, maxHeight;
  final bool circular, guides;
}

abstract interface class ImageCropProvider {
  String get name;
  ImageCropper createCropper(ui.Image image, {CropOptions options});
}

class FlutterImageCrop implements ImageCropProvider {
  const FlutterImageCrop();
  @override
  String get name => 'flutter';
  @override
  ImageCropper createCropper(
    ui.Image image, {
    CropOptions options = const CropOptions(),
  }) => ImageCropper._(image, options);
}

class ImageCropper extends ChangeNotifier {
  ImageCropper._(ui.Image source, this.options) : image = source.clone() {
    try {
      _data = _initial();
    } catch (_) {
      image.dispose();
      rethrow;
    }
  }
  final ui.Image image;
  final CropOptions options;
  late CropData _data;
  bool _closed = false;
  Size get size => Size(image.width.toDouble(), image.height.toDouble());
  void _check() {
    if (_closed) throw StateError('Cropper has been destroyed');
  }

  Rect _constrain(Rect rect) {
    final ratio = options.circular ? 1.0 : options.aspectRatio;
    final maxW = math.min(size.width, options.maxWidth),
        maxH = math.min(size.height, options.maxHeight);
    if (!rect.isFinite ||
        rect.isEmpty ||
        options.minWidth <= 0 ||
        options.minHeight <= 0 ||
        maxW < options.minWidth ||
        maxH < options.minHeight)
      throw ArgumentError('Invalid crop bounds');
    var w = rect.width.clamp(options.minWidth, maxW),
        h = rect.height.clamp(options.minHeight, maxH);
    if (ratio != null) {
      if (!ratio.isFinite || ratio <= 0)
        throw ArgumentError('Expected positive aspect ratio');
      final low = math.max(options.minWidth, options.minHeight * ratio),
          high = math.min(maxW, maxH * ratio);
      if (low > high) throw ArgumentError('Incompatible crop limits');
      w = math.min(w, h * ratio).clamp(low, high);
      h = w / ratio;
    }
    return Rect.fromLTWH(
      (rect.center.dx - w / 2).clamp(0, math.max(0.0, size.width - w)),
      (rect.center.dy - h / 2).clamp(0, math.max(0.0, size.height - h)),
      w,
      h,
    );
  }

  CropData _initial() => CropData(_constrain(Offset.zero & size));
  CropData getCropData() {
    _check();
    return _data;
  }

  void setCropData(CropData data) {
    _check();
    if (!data.rotate.isFinite ||
        !data.scaleX.isFinite ||
        !data.scaleY.isFinite ||
        data.scaleX == 0 ||
        data.scaleY == 0)
      throw ArgumentError('Invalid transform');
    _data = CropData(
      _constrain(data.rect),
      rotate: data.rotate,
      scaleX: data.scaleX,
      scaleY: data.scaleY,
    );
    notifyListeners();
  }

  void reset() {
    _check();
    setCropData(_initial());
  }

  void rotate(double degrees) => setCropData(
    CropData(
      _data.rect,
      rotate: _data.rotate + degrees,
      scaleX: _data.scaleX,
      scaleY: _data.scaleY,
    ),
  );
  void zoom(double ratio) {
    if (!ratio.isFinite) throw ArgumentError.value(ratio);
    ratio = ratio < 0 ? 1 / (1 - ratio) : 1 + ratio;
    setCropData(
      CropData(
        _data.rect,
        rotate: _data.rotate,
        scaleX: _data.scaleX * ratio,
        scaleY: _data.scaleY * ratio,
      ),
    );
  }

  void paintImage(Canvas canvas) {
    final center = _data.rect.center;
    canvas.save();
    canvas.translate(center.dx, center.dy);
    canvas.rotate(_data.rotate * math.pi / 180);
    canvas.scale(_data.scaleX, _data.scaleY);
    canvas.drawImage(
      image,
      -center,
      Paint()..filterQuality = FilterQuality.high,
    );
    canvas.restore();
  }

  Future<ui.Image> getCroppedCanvas({
    int? width,
    int? height,
    Color? fillColor,
  }) async {
    _check();
    final rect = _data.rect;
    final w =
            width ??
            (height == null ? rect.width : height * rect.width / rect.height)
                .round(),
        h =
            height ??
            (width == null ? rect.height : width * rect.height / rect.width)
                .round();
    if (w <= 0 || h <= 0) throw ArgumentError('Invalid output dimensions');
    final recorder = ui.PictureRecorder(),
        canvasSize = Size(w.toDouble(), h.toDouble());
    final canvas = Canvas(recorder);
    if (fillColor != null) canvas.drawColor(fillColor, BlendMode.src);
    if (options.circular)
      canvas.clipPath(Path()..addOval(Offset.zero & canvasSize));
    canvas.scale(w / rect.width, h / rect.height);
    canvas.translate(-rect.left, -rect.top);
    paintImage(canvas);
    final picture = recorder.endRecording();
    try {
      return await picture.toImage(w, h);
    } finally {
      picture.dispose();
    }
  }

  void destroy() => dispose();
  @override
  void dispose() {
    if (_closed) return;
    _closed = true;
    image.dispose();
    super.dispose();
  }
}

class CropSurface extends StatelessWidget {
  const CropSurface({super.key, required this.cropper});
  final ImageCropper cropper;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: cropper,
    builder: (context, _) {
      final colors = Theme.of(context).colorScheme;
      return FittedBox(
        child: SizedBox.fromSize(
          size: cropper.size,
          child: GestureDetector(
            onPanUpdate: (e) {
              final d = cropper.getCropData();
              cropper.setCropData(
                CropData(
                  d.rect.shift(e.delta),
                  rotate: d.rotate,
                  scaleX: d.scaleX,
                  scaleY: d.scaleY,
                ),
              );
            },
            child: CustomPaint(painter: _CropOverlay(cropper, colors)),
          ),
        ),
      );
    },
  );
}

class _CropOverlay extends CustomPainter {
  _CropOverlay(this.cropper, this.colors) : data = cropper.getCropData();
  final ImageCropper cropper;
  final CropData data;
  final ColorScheme colors;
  @override
  void paint(Canvas canvas, Size size) {
    cropper.paintImage(canvas);
    final rect = data.rect;
    final outline = Path();
    if (cropper.options.circular) {
      outline.addOval(rect);
    } else {
      outline.addRect(rect);
    }
    canvas.drawPath(
      Path.combine(
        PathOperation.difference,
        Path()..addRect(Offset.zero & size),
        outline,
      ),
      Paint()..color = colors.scrim.withValues(alpha: .5),
    );
    final pen = Paint()
      ..color = colors.primary
      ..style = PaintingStyle.stroke;
    canvas.drawPath(outline, pen);
    if (!cropper.options.guides) return;
    canvas.clipPath(outline);
    for (final p in [1 / 3, 2 / 3]) {
      final x = rect.left + rect.width * p, y = rect.top + rect.height * p;
      canvas.drawLine(Offset(x, rect.top), Offset(x, rect.bottom), pen);
      canvas.drawLine(Offset(rect.left, y), Offset(rect.right, y), pen);
    }
  }

  @override
  bool shouldRepaint(_CropOverlay oldDelegate) =>
      oldDelegate.data != data ||
      oldDelegate.colors != colors ||
      oldDelegate.cropper != cropper;
}
