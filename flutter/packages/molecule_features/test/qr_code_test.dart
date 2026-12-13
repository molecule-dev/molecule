import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:qr/qr.dart' as qr;
import 'package:zxing2/qrcode.dart' as zx;

void main() {
  test('QR runs preserve every dark module and symmetric margins', () {
    final image = qr.QrImage(
      qr.QrCode(
        payload: qr.QrPayload.fromString('abc'),
        errorCorrectLevel: QrErrorCorrectLevel.medium,
      ),
    );
    final cells = {
      for (final run in qrRuns(image, 3))
        for (int i = 0; i < run.length; i++) (run.x + i, run.y),
    };
    expect(cells, {
      for (int y = 0; y < image.moduleCount; y++)
        for (int x = 0; x < image.moduleCount; x++)
          if (image.isDark(y, x)) (x + 3, y + 3),
    });
    expect(buildQrPath(image, 3), startsWith('M3 3h7v1h-7Z'));
  });
  testWidgets(
    'QR renders scannable dark-theme pixels at all correction levels',
    (tester) async {
      const payload = 'https://example.org/ticket/1234';
      final key = GlobalKey();
      for (final level in QrErrorCorrectLevel.values) {
        await tester.pumpWidget(
          MaterialApp(
            theme: MoleculeTheme.dark(),
            home: Center(
              child: RepaintBoundary(
                key: key,
                child: QrCode(
                  payload,
                  errorCorrection: level,
                  margin: 4,
                  size: 300,
                ),
              ),
            ),
          ),
        );
        expect(find.bySemanticsLabel('QR code for $payload'), findsOneWidget);
        final boundary =
            key.currentContext!.findRenderObject()! as RenderRepaintBoundary;
        final decoded = await tester.runAsync(() async {
          final pixels = await boundary.toImage();
          try {
            final bytes = await pixels.toByteData();
            final source = zx.RGBLuminanceSource(
              pixels.width,
              pixels.height,
              bytes!.buffer.asInt32List(),
            );
            return zx.QRCodeReader()
                .decode(zx.BinaryBitmap(zx.GlobalHistogramBinarizer(source)))
                .text;
          } finally {
            pixels.dispose();
          }
        });
        expect(decoded, payload);
      }
    },
  );
  testWidgets(
    'QR reports a single image with decorative logo and custom accessible name',
    (tester) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: Center(
            child: QrCode(
              'hello',
              ariaLabel: 'Ticket',
              description: 'Cinema',
              logo: Text('Mark'),
            ),
          ),
        ),
      );
      expect(tester.getSize(find.text('Mark')), const Size.square(40));
      expect(tester.getSemantics(find.byType(QrCode)).hint, 'Cinema');
      expect(find.bySemanticsLabel('Ticket'), findsOneWidget);
    },
  );
}
