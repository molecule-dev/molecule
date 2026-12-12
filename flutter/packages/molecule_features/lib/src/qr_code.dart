import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:qr/qr.dart' as qr;
export 'package:qr/qr.dart' show QrErrorCorrectLevel;

typedef QrRun = ({int x, int y, int length});
Iterable<QrRun> qrRuns(qr.QrImage image, int margin) sync* {
  for (int y = 0; y < image.moduleCount; y++) {
    int x = 0;
    while (x < image.moduleCount) {
      if (!image.isDark(y, x)) {
        x++;
        continue;
      }
      final start = x;
      while (x < image.moduleCount && image.isDark(y, x)) {
        x++;
      }
      yield (x: start + margin, y: y + margin, length: x - start);
    }
  }
}

String buildQrPath(qr.QrImage image, int margin) => qrRuns(
  image,
  margin,
).map((r) => 'M${r.x} ${r.y}h${r.length}v1h-${r.length}Z').join();

class QrCode extends StatelessWidget {
  const QrCode(
    this.value, {
    super.key,
    this.size = 200,
    this.margin = 2,
    this.errorCorrection = qr.QrErrorCorrectLevel.medium,
    this.foreground,
    this.background,
    this.logo,
    this.logoSize,
    this.description,
    this.ariaLabel,
  }) : assert(margin >= 0),
       assert(size > 0);
  final String value;
  final double size;
  final double? logoSize;
  final int margin;
  final qr.QrErrorCorrectLevel errorCorrection;
  final Color? foreground, background;
  final Widget? logo;
  final String? description, ariaLabel;
  // Keep the scanner polarity stable when the application changes to dark mode.
  static final _palette = MoleculeTheme.light().colorScheme;
  @override
  Widget build(BuildContext context) {
    final image = qr.QrImage(
      qr.QrCode(
        payload: qr.QrPayload.fromString(value),
        errorCorrectLevel: errorCorrection,
      ),
    );
    return Semantics(
      image: true,
      label:
          ariaLabel ??
          t(
            'qrCode.aria.label',
            values: {'value': value},
            defaultValue: 'QR code for $value',
          ),
      hint: description,
      excludeSemantics: true,
      child: SizedBox.square(
        dimension: size,
        child: CustomPaint(
          painter: _MatrixPainter(
            image,
            margin,
            foreground ?? _palette.onSurface,
            background ?? _palette.surface,
          ),
          child: logo == null
              ? null
              : Center(
                  child: SizedBox.square(
                    dimension: logoSize ?? size * .2,
                    child: logo,
                  ),
                ),
        ),
      ),
    );
  }
}

class _MatrixPainter extends CustomPainter {
  _MatrixPainter(this.image, this.margin, this.ink, this.paper);
  final qr.QrImage image;
  final int margin;
  final Color ink, paper;
  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..isAntiAlias = false
      ..color = paper;
    canvas.drawRect(Offset.zero & size, paint);
    paint.color = ink;
    final scale = size.shortestSide / (image.moduleCount + 2 * margin);
    for (final run in qrRuns(image, margin)) {
      canvas.drawRect(
        Rect.fromLTRB(
          run.x * scale,
          run.y * scale,
          (run.x + run.length) * scale,
          (run.y + 1) * scale,
        ),
        paint,
      );
    }
  }

  @override
  bool shouldRepaint(_MatrixPainter old) =>
      image != old.image ||
      margin != old.margin ||
      ink != old.ink ||
      paper != old.paper;
}
