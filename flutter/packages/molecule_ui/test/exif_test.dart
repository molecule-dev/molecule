import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  test(
    'EXIF rejects invalid values, normalizes camera names and rounds notations',
    () {
      for (final n in [null, double.nan, 0, -1, double.infinity]) {
        expect(ui.formatAperture(n), isNull);
        expect(ui.formatIso(n), isNull);
        expect(ui.formatShutter(n), isNull);
        expect(ui.formatFocalLength(n), isNull);
      }
      expect(ui.formatCamera(' Canon ', 'CANON EOS'), 'CANON EOS');
      expect(ui.formatCamera(' A ', 'B '), 'A B');
      expect(ui.formatCamera(null, ' '), isNull);
      expect(ui.formatAperture(1.86), 'f/1.9');
      expect(ui.formatAperture(4), 'f/4');
      expect(ui.formatShutter(.004), '1/250 s');
      expect(ui.formatShutter(2.53), '2.5 s');
      expect(ui.formatIso(399.6), 'ISO 400');
      expect(ui.formatFocalLength(35.5), '35.5 mm');
      expect(ui.formatExifTimestamp('broken'), isNull);
    },
  );
  test('EXIF coordinates encode both axes and build precise OpenStreetMap destinations', () {
    expect(ui.formatGps(-1.5, 2.25), '''1° 30' 0.00" S, 2° 15' 0.00" E''');
    expect(ui.formatGps(0, -1), '''0° 0' 0.00" N, 1° 0' 0.00" W''');
    expect(ui.formatGps(null, 0), isNull);
    expect(ui.buildMapLink(0, double.nan), isNull);
    expect(
      ui.buildMapLink(-1.5, 2.25).toString(),
      'https://www.openstreetmap.org/?mlat=-1.500000&mlon=2.250000#map=15/-1.500000/2.250000',
    );
  });
  testWidgets(
    'EXIF combines exposure details and removes location data and links when disabled',
    (tester) async {
      final opened = <Uri>[];
      for (final gps in [true, false]) {
        await tester.pumpWidget(
          MaterialApp(
            theme: MoleculeTheme.light(),
            home: Scaffold(
              body: ui.ExifPanel(
                showGps: gps,
                compact: !gps,
                heading: gps ? null : 'Details',
                openMap: opened.add,
                exif: ui.ExifData(
                  make: 'Canon',
                  model: 'EOS',
                  lensModel: 'Prime',
                  exposureTime: .01,
                  fNumber: 2,
                  iso: 200,
                  focalLength: 50,
                  focalLength35mm: gps ? 75 : 50,
                  gpsLatitude: 1,
                  gpsLongitude: 2,
                  software: '  Editor  ',
                  dateTimeOriginal: DateTime(2026, 3, 5),
                ),
              ),
            ),
          ),
        );
        for (final text in [
          'Frame metadata',
          gps ? 'EXIF' : 'Details',
          'Canon EOS',
          'Prime',
          'f/2 · 1/100 s · ISO 200 · 50 mm',
          'Editor',
          'Captured',
        ]) {
          expect(find.text(text), findsOneWidget);
        }
        expect(find.text('75 mm'), gps ? findsOneWidget : findsNothing);
        expect(find.text('GPS'), gps ? findsOneWidget : findsNothing);
        expect(find.textContaining('°'), gps ? findsOneWidget : findsNothing);
        if (gps)
          await tester.tap(find.byType(TextButton));
        else
          expect(find.byType(TextButton), findsNothing);
      }
      expect(opened.single.host, 'www.openstreetmap.org');
      final date = DateTime(2026, 3, 5);
      expect(
        ui.formatExifTimestamp(date, locale: 'fr'),
        isNot(ui.formatExifTimestamp(date, locale: 'en')),
      );
    },
  );
}
