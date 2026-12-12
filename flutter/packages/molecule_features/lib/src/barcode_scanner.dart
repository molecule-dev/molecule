import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';
import 'package:mobile_scanner/mobile_scanner.dart' as mobile;
import 'package:molecule_core/molecule_core.dart';

enum BarcodeFormat {
  aztec('aztec', mobile.BarcodeFormat.aztec),
  code128('code_128', mobile.BarcodeFormat.code128),
  code39('code_39', mobile.BarcodeFormat.code39),
  code93('code_93', mobile.BarcodeFormat.code93),
  codabar('codabar', mobile.BarcodeFormat.codabar),
  dataMatrix('data_matrix', mobile.BarcodeFormat.dataMatrix),
  ean8('ean_8', mobile.BarcodeFormat.ean8),
  ean13('ean_13', mobile.BarcodeFormat.ean13),
  itf('itf', mobile.BarcodeFormat.itf14),
  pdf417('pdf417', mobile.BarcodeFormat.pdf417),
  qrCode('qr_code', mobile.BarcodeFormat.qrCode),
  upcA('upc_a', mobile.BarcodeFormat.upcA),
  upcE('upc_e', mobile.BarcodeFormat.upcE),
  unknown('unknown', mobile.BarcodeFormat.unknown);

  const BarcodeFormat(this.id, this.native);
  final String id;
  final mobile.BarcodeFormat native;
}

/// Default symbologies scanned when `formats` is omitted.
const defaultBarcodeFormats = <BarcodeFormat>[
  BarcodeFormat.ean13,
  BarcodeFormat.upcA,
  BarcodeFormat.code128,
  BarcodeFormat.qrCode,
];

const _zxingNames = <String, String>{
  'aztec': 'AZTEC',
  'code_128': 'CODE_128',
  'code_39': 'CODE_39',
  'code_93': 'CODE_93',
  'codabar': 'CODABAR',
  'data_matrix': 'DATA_MATRIX',
  'ean_8': 'EAN_8',
  'ean_13': 'EAN_13',
  'itf': 'ITF',
  'pdf417': 'PDF_417',
  'qr_code': 'QR_CODE',
  'upc_a': 'UPC_A',
  'upc_e': 'UPC_E',
};

/// Builds a ZXing `DecodeHintType.POSSIBLE_FORMATS` hints map for W3C format names.
/// Returns `null` when [formats] is empty or none map onto [zxingFormats].
Map<TKey, List<TFormat>>? buildZxingHints<TKey, TFormat>(
  Iterable<String> formats, {
  required Map<String, TFormat> zxingFormats,
  required TKey possibleFormatsKey,
}) {
  final resolved = <TFormat>[];
  for (final format in formats) {
    final zxingName = _zxingNames[format.trim().toLowerCase()];
    if (zxingName == null) continue;
    final mapped = zxingFormats[zxingName];
    if (mapped != null && !resolved.contains(mapped)) {
      resolved.add(mapped);
    }
  }
  if (resolved.isEmpty) return null;
  return {possibleFormatsKey: resolved};
}

typedef BarcodeScanResult = ({BarcodeFormat format, String value});

enum ScannerError {
  permissionDenied('permission_denied', 'Camera permission denied'),
  noCamera('no_camera', 'No camera found'),
  unsupported('unsupported', 'Camera not supported in this browser'),
  detectorFailure('detector_failure', 'Barcode detector failed'),
  fallbackUnavailable(
    'fallback_unavailable',
    'Barcode scanner library could not be loaded',
  );

  const ScannerError(this.code, this.fallback);
  final String code, fallback;
  String get message => t('barcodeScanner.error.$code', defaultValue: fallback);
}

typedef ScanFailure = ({ScannerError error, Object cause});

extension ScanFailureFields on ScanFailure {
  String get code => error.code;
  String get message => error.message;
}

/// Injectable primary detector matching W3C `BarcodeDetector`.
abstract interface class BarcodeDetectorLike {
  Future<List<BarcodeScanResult>> detect();
}

/// Injectable fallback decoder mirroring ZXing `BrowserMultiFormatReader`.
abstract interface class BarcodeFallbackReader {
  Future<BarcodeScanResult?> decodeOnce();
  void reset();
}

typedef BarcodeFallbackLoader = Future<BarcodeFallbackReader?> Function(
  List<BarcodeFormat> formats,
);

/// Exception thrown by fallback decoders when a single frame contains no barcode.
class BarcodeNotFoundException implements Exception {
  const BarcodeNotFoundException();
}

enum _ScannerPhase { starting, scanning, stopped, error }

class BarcodeScanner extends StatefulWidget {
  const BarcodeScanner({
    super.key,
    required this.onScan,
    this.onError,
    this.formats = defaultBarcodeFormats,
    this.continuous = false,
    this.dedupe = const Duration(milliseconds: 1500),
    this.interval = const Duration(milliseconds: 200),
    this.resolution = const Size(640, 480),
    this.detections,
    this.detector,
    this.useDetector = false,
    this.loadFallback,
    this.preview,
    this.clock = DateTime.now,
  });
  final ValueChanged<BarcodeScanResult> onScan;
  final ValueChanged<ScanFailure>? onError;
  final List<BarcodeFormat> formats;
  final bool continuous;
  final Duration dedupe, interval;
  final Size resolution;

  /// Supply both for a hardware reader or a custom camera implementation.
  final Stream<BarcodeScanResult>? detections;

  /// When [useDetector] is true, runs a frame-poll loop against [detector] or falls
  /// back to [loadFallback] when [detector] is null.
  final bool useDetector;
  final BarcodeDetectorLike? detector;
  final BarcodeFallbackLoader? loadFallback;
  final Widget? preview;
  final DateTime Function() clock;
  @override
  State<BarcodeScanner> createState() => _ScannerState();
}

class _ScannerState extends State<BarcodeScanner> with WidgetsBindingObserver {
  mobile.MobileScannerController? controller;
  StreamSubscription<BarcodeScanResult>? subscription;
  Timer? pollTimer;
  BarcodeFallbackReader? fallbackReader;
  int generation = 0;
  bool polling = false;
  String? last;
  DateTime? lastAt;
  _ScannerPhase phase = _ScannerPhase.starting;
  ScannerError? error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _connect();
  }

  void _connect() {
    final gen = ++generation;
    last = null;
    lastAt = null;
    error = null;
    polling = false;
    if (widget.detections != null) {
      phase = _ScannerPhase.scanning;
      subscription = widget.detections!.listen(_accept, onError: _fail);
    } else if (widget.useDetector) {
      phase = _ScannerPhase.starting;
      unawaited(_startDetectorPipeline(gen));
    } else {
      phase = _ScannerPhase.starting;
      controller = mobile.MobileScannerController(
        cameraResolution: widget.resolution,
        detectionTimeoutMs: widget.interval.inMilliseconds,
        formats: widget.formats
            .where((f) => f != BarcodeFormat.unknown)
            .map((f) => f.native)
            .toList(),
      )..addListener(_checkCamera);
    }
  }

  Future<void> _startDetectorPipeline(int gen) async {
    final primary = widget.detector;
    if (primary != null) {
      if (!mounted || gen != generation) return;
      setState(() => phase = _ScannerPhase.scanning);
      _schedulePoll(gen, () async {
        final hits = await primary.detect();
        if (!mounted || gen != generation) return;
        for (final hit in hits) {
          _accept(hit);
          if (phase != _ScannerPhase.scanning) return;
        }
      });
      return;
    }

    final loader = widget.loadFallback;
    if (loader == null) {
      if (mounted && gen == generation) {
        _fail(ScannerError.fallbackUnavailable);
      }
      return;
    }

    try {
      final reader = await loader(widget.formats);
      if (!mounted || gen != generation) {
        reader?.reset();
        return;
      }
      if (reader == null) {
        _fail(ScannerError.fallbackUnavailable);
        return;
      }
      fallbackReader = reader;
      setState(() => phase = _ScannerPhase.scanning);
      _schedulePoll(gen, () async {
        try {
          final hit = await reader.decodeOnce();
          if (!mounted || gen != generation) return;
          if (hit != null) _accept(hit);
        } on BarcodeNotFoundException {
          // Frame had no visible barcode; continue polling.
        }
      });
    } catch (e) {
      if (mounted && gen == generation) {
        _fail(ScannerError.fallbackUnavailable);
      }
    }
  }

  void _schedulePoll(int gen, Future<void> Function() tick) {
    pollTimer?.cancel();
    pollTimer = Timer.periodic(widget.interval, (_) {
      if (!mounted ||
          gen != generation ||
          phase != _ScannerPhase.scanning ||
          polling) {
        return;
      }
      polling = true;
      unawaited(
        tick()
            .catchError((Object e) {
              if (mounted && gen == generation) _fail(e);
            })
            .whenComplete(() {
              polling = false;
            }),
      );
    });
  }

  void _checkCamera() {
    final source = controller;
    if (source == null) return;
    final failure = source.value.error;
    if (failure != null) {
      scheduleMicrotask(() {
        if (source == controller) _fail(failure);
      });
    }
  }

  void _disconnect() {
    generation++;
    pollTimer?.cancel();
    pollTimer = null;
    fallbackReader?.reset();
    fallbackReader = null;
    unawaited(subscription?.cancel());
    subscription = null;
    final old = controller;
    controller = null;
    old?.removeListener(_checkCamera);
    unawaited(old?.dispose());
  }

  @override
  void didUpdateWidget(BarcodeScanner oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.detections != widget.detections ||
        oldWidget.useDetector != widget.useDetector ||
        oldWidget.detector != widget.detector ||
        oldWidget.loadFallback != widget.loadFallback ||
        oldWidget.continuous != widget.continuous ||
        oldWidget.resolution != widget.resolution ||
        oldWidget.interval != widget.interval ||
        !listEquals(oldWidget.formats, widget.formats)) {
      _disconnect();
      _connect();
    }
  }

  void _fail(Object cause) {
    if (!mounted || phase == _ScannerPhase.stopped || error != null) return;
    final code = switch (cause) {
      ScannerError e => e,
      mobile.MobileScannerException(
        errorCode: mobile.MobileScannerErrorCode.permissionDenied,
      ) =>
        ScannerError.permissionDenied,
      mobile.MobileScannerException(
        errorCode: mobile.MobileScannerErrorCode.unsupported,
      ) =>
        ScannerError.unsupported,
      mobile.MobileScannerException(
        errorCode: mobile.MobileScannerErrorCode.controllerUninitialized,
      ) =>
        ScannerError.noCamera,
      _ => ScannerError.detectorFailure,
    };
    setState(() {
      error = code;
      phase = _ScannerPhase.error;
    });
    pollTimer?.cancel();
    pollTimer = null;
    fallbackReader?.reset();
    fallbackReader = null;
    unawaited(controller?.stop());
    unawaited(subscription?.cancel());
    widget.onError?.call((error: code, cause: cause));
  }

  void _accept(BarcodeScanResult scan) {
    if (!mounted ||
        phase == _ScannerPhase.stopped ||
        error != null ||
        scan.value.isEmpty) {
      return;
    }
    if (scan.format != BarcodeFormat.unknown &&
        !widget.formats.contains(scan.format)) {
      return;
    }
    final now = widget.clock();
    if (scan.value == last &&
        lastAt != null &&
        now.difference(lastAt!) < widget.dedupe) {
      return;
    }
    last = scan.value;
    lastAt = now;
    if (!widget.continuous) {
      setState(() => phase = _ScannerPhase.stopped);
      pollTimer?.cancel();
      pollTimer = null;
      fallbackReader?.reset();
      fallbackReader = null;
      unawaited(controller?.stop());
      unawaited(subscription?.cancel());
    }
    widget.onScan(scan);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (phase == _ScannerPhase.stopped ||
        error != null ||
        controller?.value.hasCameraPermission != true) {
      return;
    }
    if (state == AppLifecycleState.resumed) {
      unawaited(controller?.start());
    }
    if (state == AppLifecycleState.inactive) {
      unawaited(controller?.stop());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _disconnect();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final camera = controller;
    final scanning = t(
      'barcodeScanner.status.scanning',
      defaultValue: 'Scanning…',
    );
    final starting = t(
      'barcodeScanner.status.starting',
      defaultValue: 'Starting camera…',
    );
    final aspect = widget.resolution.height > 0
        ? widget.resolution.width / widget.resolution.height
        : 4 / 3;
    final inactive = phase == _ScannerPhase.stopped || error != null;

    return Semantics(
      container: true,
      label: t(
        'barcodeScanner.aria.region',
        defaultValue: 'Barcode scanner camera view',
      ),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: widget.resolution.width),
        child: AspectRatio(
          aspectRatio: aspect,
          child: Stack(
            fit: StackFit.expand,
            children: [
              if (!inactive)
                camera == null
                    ? widget.preview ?? const SizedBox.shrink()
                    : mobile.MobileScanner(
                        key: ObjectKey(camera),
                        controller: camera,
                        onDetectError: (e, _) => _fail(e),
                        onDetect: (capture) {
                          if (camera != controller) return;
                          for (final item in capture.barcodes) {
                            final format = widget.formats
                                .where((f) => f.native == item.format)
                                .firstOrNull;
                            if (format != null && item.rawValue != null) {
                              _accept((format: format, value: item.rawValue!));
                            }
                          }
                        },
                      ),
              Align(
                alignment: Alignment.bottomCenter,
                child: Semantics(
                  liveRegion: true,
                  child: error != null
                      ? Text(error!.message)
                      : phase == _ScannerPhase.stopped
                      ? Text(
                          t(
                            'barcodeScanner.status.stopped',
                            defaultValue: 'Scan complete',
                          ),
                        )
                      : camera == null
                      ? Text(
                          phase == _ScannerPhase.starting ? starting : scanning,
                        )
                      : ValueListenableBuilder(
                          valueListenable: camera,
                          builder: (_, state, _) =>
                              Text(state.isRunning ? scanning : starting),
                        ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
