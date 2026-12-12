import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'scanner filters formats and releases the reader after a single scan',
    (tester) async {
      final scans = StreamController<BarcodeScanResult>();
      final values = <String>[];
      await tester.pumpWidget(
        host(
          BarcodeScanner(
            detections: scans.stream,
            onScan: (result) => values.add(result.value),
            preview: const Text('Preview'),
          ),
        ),
      );
      expect(find.text('Scanning…'), findsOneWidget);
      scans.add((format: BarcodeFormat.aztec, value: 'excluded'));
      scans.add((format: BarcodeFormat.code128, value: 'first'));
      scans.add((format: BarcodeFormat.qrCode, value: 'second'));
      await tester.pumpAndSettle();
      expect(scans.hasListener, isFalse);
      expect(values, ['first']);
      expect(find.text('Scan complete'), findsOneWidget);
      expect(find.text('Preview'), findsNothing);
      unawaited(scans.close());
      await tester.pump();
    },
  );
  testWidgets(
    'scanner cooldown applies to consecutive codes and expires at the boundary',
    (tester) async {
      final scans = StreamController<BarcodeScanResult>();
      var now = DateTime.utc(2025);
      final values = <String>[];
      await tester.pumpWidget(
        host(
          BarcodeScanner(
            detections: scans.stream,
            onScan: (r) => values.add(r.value),
            continuous: true,
            formats: const [BarcodeFormat.aztec],
            clock: () => now,
          ),
        ),
      );
      Future<void> read(String v, int delta) async {
        now = now.add(Duration(milliseconds: delta));
        scans.add((format: BarcodeFormat.aztec, value: v));
        await tester.pump();
      }

      await read('a', 0);
      await read('a', 1499);
      await read('a', 1);
      await read('b', 1);
      await read('a', 1);
      expect(values, ['a', 'a', 'b', 'a']);
      await tester.pumpWidget(const SizedBox());
      expect(scans.hasListener, isFalse);
      unawaited(scans.close());
      await tester.pump();
    },
  );
  testWidgets(
    'scanner replaces an active reader and reports localized errors once',
    (tester) async {
      final failures = <ScanFailure>[];
      final streams = <StreamController<BarcodeScanResult>>[];
      for (final error in ScannerError.values) {
        final reader = StreamController<BarcodeScanResult>();
        streams.add(reader);
        await tester.pumpWidget(
          host(
            BarcodeScanner(
              detections: reader.stream,
              onScan: (_) => fail('unexpected scan'),
              onError: failures.add,
            ),
          ),
        );
        expect(find.text('Scanning…'), findsOneWidget);
        reader.addError(error);
        reader.addError(error);
        await tester.pumpAndSettle();
        expect(find.text(error.message), findsOneWidget);
        expect(reader.hasListener, isFalse);
      }
      expect(failures.map((f) => f.error), ScannerError.values);
      for (final stream in streams) {
        unawaited(stream.close());
        await tester.pump();
      }
    },
  );
}
