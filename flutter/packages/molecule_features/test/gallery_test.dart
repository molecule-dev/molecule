import 'dart:convert';
import 'dart:ui' show PointerDeviceKind;

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
final photos = List.generate(
  3,
  (i) => GalleryItem(
    src: MemoryImage(
      base64Decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      ),
    ),
    width: 200,
    height: 200,
    alt: 'Photo $i',
    caption: Text('Caption $i'),
  ),
);
void main() {
  test('gallery retains provider defaults separately from explicit zoom and counter overrides', () {
    final defaults = GalleryOptions(items: photos);
    expect(defaults.showCounter, isTrue);
    expect(defaults.zoomable, isTrue);
    expect(defaults.counterOverride, isNull);
    expect(defaults.zoomOverride, isNull);
    final custom = GalleryOptions(
      items: photos,
      zoomable: false,
      showCounter: true,
    );
    expect(custom.counterOverride, isTrue);
    expect(custom.zoomOverride, isFalse);
    expect(custom.zoomable, isFalse);
  });
  testWidgets(
    'gallery tracks closed state, bounds, live navigation and one close per dismissal',
    (tester) async {
      await tester.pumpWidget(host(const Text('Open')));
      int closed = 0;
      final g = const FlutterGallery().createGallery(
        tester.element(find.text('Open')),
        GalleryOptions(
          items: photos,
          startIndex: 1,
          onClose: () => closed++,
          showThumbnails: true,
        ),
      );
      g.next();
      g.next();
      g.goTo(-1);
      expect(g.getCurrentIndex(), 2);
      g.previous();
      expect(g.getCurrentIndex(), 1);
      g.open();
      await tester.pumpAndSettle();
      expect(find.text('2 / 3'), findsOneWidget);
      expect(find.byType(InteractiveViewer), findsOneWidget);
      expect(find.byType(Image), findsNWidgets(4));
      g.open(2);
      await tester.pumpAndSettle();
      expect(find.text('Caption 2'), findsOneWidget);
      g.next();
      await tester.pumpAndSettle();
      expect(find.text('Caption 0'), findsOneWidget);
      g.close();
      await tester.pumpAndSettle();
      expect(closed, 1);
      expect(find.byType(PhotoLightbox), findsNothing);
    },
  );
  testWidgets(
    'lightbox supports keyboard wrap, buttons, captions, no zoom and escape',
    (tester) async {
      await tester.pumpWidget(host(const Text('Open')));
      final seen = <int>[];
      final g = const FlutterGallery().createGallery(
        tester.element(find.text('Open')),
        GalleryOptions(
          items: photos,
          zoomable: false,
          showCounter: false,
          onIndexChange: seen.add,
        ),
      );
      g.open();
      await tester.pumpAndSettle();
      expect(find.text('1 / 3'), findsNothing);
      expect(find.byType(InteractiveViewer), findsNothing);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
      await tester.pumpAndSettle();
      expect(find.text('Caption 2'), findsOneWidget);
      await tester.tap(find.byTooltip('Next'));
      await tester.pumpAndSettle();
      expect(seen, [2, 0]);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.byType(PhotoLightbox), findsNothing);
    },
  );
  testWidgets(
    'image gallery caps thumbnails and separates controlled and local selection',
    (tester) async {
      final selected = <int>[];
      Widget view(int? index) => host(
        ImageGallery(
          images: photos,
          maxThumbnails: 2,
          selectedIndex: index,
          onSelect: selected.add,
        ),
      );
      await tester.pumpWidget(view(null));
      await tester.pumpAndSettle();
      expect(find.text('+1'), findsOneWidget);
      await tester.tap(find.byType(Image).last);
      await tester.pumpAndSettle();
      expect(
        tester.widget<Image>(find.byType(Image).first).semanticLabel,
        'Photo 1',
      );
      await tester.pumpWidget(view(0));
      await tester.tap(find.byType(Image).last);
      await tester.pumpAndSettle();
      expect(
        tester.widget<Image>(find.byType(Image).first).semanticLabel,
        'Photo 0',
      );
      expect(selected, [1, 1]);
    },
  );
  testWidgets(
    'carousel respects controlled positions, loop edges and dot navigation',
    (tester) async {
      final events = <int>[];
      Widget view(int? index, bool loop) => host(
        Carousel(
          index: index,
          children: const [Text('One'), Text('Two')],
          loop: loop,
          onChange: events.add,
        ),
      );
      await tester.pumpWidget(view(0, true));
      await tester.tap(find.byTooltip('Previous'));
      await tester.pump();
      expect(events, [1]);
      expect(find.text('One'), findsOneWidget);
      await tester.pumpWidget(view(null, false));
      expect(
        tester.widget<IconButton>(find.byType(IconButton).first).onPressed,
        isNull,
      );
      await tester.tap(find.byTooltip('Go to slide 2'));
      await tester.pump();
      expect(find.text('Two'), findsOneWidget);
    },
  );
  testWidgets(
    'carousel pauses autoplay while hovered and cancels timers on disposal',
    (tester) async {
      await tester.pumpWidget(
        host(
          const Carousel(
            children: [Text('A'), Text('B')],
            autoplay: Duration(seconds: 1),
            showDots: false,
            showArrows: false,
          ),
        ),
      );
      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: const Offset(400, 500));
      await mouse.moveTo(tester.getCenter(find.text('A')));
      await tester.pump(const Duration(seconds: 2));
      expect(find.text('A'), findsOneWidget);
      await mouse.moveTo(const Offset(400, 500));
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('B'), findsOneWidget);
      await tester.pumpWidget(host(const SizedBox()));
      await mouse.removePointer();
    },
  );
}
