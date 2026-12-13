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

  test(
    'defaultBarcodeFormats and buildZxingHints map W3C symbologies cleanly',
    () {
      expect(defaultBarcodeFormats, [
        BarcodeFormat.ean13,
        BarcodeFormat.upcA,
        BarcodeFormat.code128,
        BarcodeFormat.qrCode,
      ]);
      const table = {'EAN_13': 1, 'QR_CODE': 2, 'PDF_417': 3, 'ITF': 4};
      expect(
        buildZxingHints<String, int>(
          const [],
          zxingFormats: table,
          possibleFormatsKey: 'POSSIBLE',
        ),
        isNull,
      );
      expect(
        buildZxingHints<String, int>(
          const ['nonexistent'],
          zxingFormats: table,
          possibleFormatsKey: 'POSSIBLE',
        ),
        isNull,
      );
      final hints = buildZxingHints<String, int>(
        const ['ean_13', 'QR_CODE', 'pdf417', 'itf', 'ean_13'],
        zxingFormats: table,
        possibleFormatsKey: 'POSSIBLE',
      );
      expect(hints, {
        'POSSIBLE': [1, 2, 3, 4],
      });
    },
  );

  testWidgets(
    'scanner detector and fallback pipeline handles starting->scanning, misses, teardown and prop restarts',
    (tester) async {
      var loaderCalls = 0;
      var resetCalls = 0;
      var decodeAttempt = 0;
      final scans = <BarcodeScanResult>[];
      final failures = <ScanFailure>[];

      final fallback = _FakeFallbackReader(
        onDecode: () async {
          decodeAttempt++;
          if (decodeAttempt == 1) throw const BarcodeNotFoundException();
          return (format: BarcodeFormat.unknown, value: 'FALLBACK-42');
        },
        onReset: () => resetCalls++,
      );
      Future<BarcodeFallbackReader?> loadFallback(List<BarcodeFormat> _) async {
        loaderCalls++;
        return fallback;
      }

      await tester.pumpWidget(
        host(
          BarcodeScanner(
            useDetector: true,
            loadFallback: loadFallback,
            continuous: true,
            interval: const Duration(milliseconds: 20),
            dedupe: const Duration(milliseconds: 500),
            onScan: scans.add,
            onError: failures.add,
          ),
        ),
      );
      expect(find.text('Starting camera…'), findsOneWidget);
      await tester.pump();
      expect(find.text('Scanning…'), findsOneWidget);
      expect(loaderCalls, 1);

      // Equal formats & dedupe changes must NOT restart acquisition.
      await tester.pumpWidget(
        host(
          BarcodeScanner(
            useDetector: true,
            loadFallback: loadFallback,
            continuous: true,
            formats: List<BarcodeFormat>.of(defaultBarcodeFormats),
            interval: const Duration(milliseconds: 20),
            dedupe: const Duration(milliseconds: 900),
            onScan: scans.add,
            onError: failures.add,
          ),
        ),
      );
      expect(loaderCalls, 1);

      // Continuous prop change MUST restart acquisition.
      await tester.pumpWidget(
        host(
          BarcodeScanner(
            useDetector: true,
            loadFallback: loadFallback,
            continuous: false,
            interval: const Duration(milliseconds: 20),
            onScan: scans.add,
            onError: failures.add,
          ),
        ),
      );
      await tester.pump();
      expect(loaderCalls, 2);
      expect(resetCalls, 1);

      await tester.pump(const Duration(milliseconds: 25));
      expect(scans, isEmpty);
      await tester.pump(const Duration(milliseconds: 25));
      expect(scans.single.value, 'FALLBACK-42');
      expect(scans.single.format, BarcodeFormat.unknown);
      expect(find.text('Scan complete'), findsOneWidget);
      expect(resetCalls, 2);

      // Null fallback loader emits fallback_unavailable without crashing.
      await tester.pumpWidget(
        host(
          BarcodeScanner(
            useDetector: true,
            onScan: (_) {},
            onError: failures.add,
          ),
        ),
      );
      await tester.pump();
      expect(failures.single.code, 'fallback_unavailable');
      expect(failures.single.message, ScannerError.fallbackUnavailable.message);
    },
  );
}

class _FakeFallbackReader implements BarcodeFallbackReader {
  _FakeFallbackReader({required this.onDecode, required this.onReset});
  final Future<BarcodeScanResult?> Function() onDecode;
  final VoidCallback onReset;
  @override
  Future<BarcodeScanResult?> decodeOnce() => onDecode();
  @override
  void reset() => onReset();
}
