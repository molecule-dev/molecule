import 'dart:async';
import 'dart:convert';

import 'package:flutter/gestures.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image/image.dart' as codec;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_features/molecule_features.dart' as f;

void main() {
  test('image coordinates invert zoom and pan with finite bounds', () {
    const view = f.ImageCanvasView(zoom: 2, pan: Offset(6, -6));
    expect(
      view.toImage(
        const Offset(58, 46),
        const Size.square(100),
        const Size(40, 20),
      ),
      const Offset(21, 11),
    );
    expect(
      view
          .drag(
            const Offset(500, -500),
            const Size.square(100),
            const Size(40, 20),
          )
          .pan,
      const Offset(70, -60),
    );
    expect(view.scale(99).zoom, 32);
    expect(view.scale(.001).zoom, .05);
    const invalid = f.ImageCanvasView(
      zoom: double.nan,
      pan: Offset(double.infinity, double.nan),
    );
    expect(invalid.pan, Offset.zero);
    expect(invalid.zoom, 1);
  });
  testWidgets(
    'canvas exports the painted filters and framing as PNG JPEG and WebP',
    (tester) async {
      final pixels = codec.Image(width: 20, height: 20);
      codec.fill(pixels, color: codec.ColorRgb8(200, 40, 20));
      final source = MemoryImage(codec.encodePng(pixels));
      final key = GlobalKey<f.ImageCanvasState>();
      var view = const f.ImageCanvasView();
      Future<void> draw(f.ImageCanvasFilters filters) async {
        await tester.pumpWidget(
          MaterialApp(
            home: Center(
              child: f.ImageCanvas(
                key: key,
                source: source,
                filters: filters,
                view: view,
                size: const Size.square(40),
                onChange: (next) => view = next,
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
      }

      Future<codec.Image> export(String type) async {
        final url = (await tester.runAsync(
          () => key.currentState!.toDataURL(type, .95),
        ))!;
        expect(url, startsWith('data:$type;base64,'));
        return codec.decodeImage(base64Decode(url.split(',').last))!;
      }

      await tester.runAsync(() async {
        final completer = source.resolve(ImageConfiguration.empty).completer!;
        final loaded = Completer<void>();
        final listener = ImageStreamListener((info, _) {
          info.dispose();
          loaded.complete();
        });
        completer.addListener(listener);
        await loaded.future;
        completer.removeListener(listener);
      });
      await draw(
        const f.ImageCanvasFilters(
          brightness: .5,
          contrast: double.nan,
          hue: 360,
        ),
      );
      final png = await export('image/png');
      expect(png.width, 40);
      expect(png.getPixel(0, 0).a, 0);
      expect(png.getPixel(20, 20).r, closeTo(100, 1));
      final center = tester.getCenter(find.byType(f.ImageCanvas));
      await tester.sendEventToBinding(
        PointerScrollEvent(position: center, scrollDelta: const Offset(0, -10)),
      );
      expect(view.zoom, 1.1);
      await draw(
        const f.ImageCanvasFilters(
          grayscale: 2,
          contrast: 1.2,
          saturation: .5,
          hue: -90,
          sepia: .2,
          sharpen: .4,
          blur: 1,
        ),
      );
      final gray = (await export('image/png')).getPixel(20, 20);
      expect(gray.r, greaterThan(0));
      expect(gray.r, closeTo(gray.b, 1));
      await tester.dragFrom(center, const Offset(25, 0));
      expect(view.pan.dx, greaterThan(0));
      view = const f.ImageCanvasView(zoom: 2, pan: Offset(15, 0));
      await draw(const f.ImageCanvasFilters());
      final jpeg = await export('image/jpeg');
      expect(jpeg.getPixel(30, 20).r, closeTo(200, 10));
      expect(jpeg.getPixel(2, 20).r, lessThan(10));
      final webp = await export('image/webp');
      expect(webp.getPixel(30, 20).r, closeTo(200, 10));
      expect(webp.getPixel(2, 20).a, 0);
    },
  );
}
