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
  upcE('upc_e', mobile.BarcodeFormat.upcE);

  const BarcodeFormat(this.id, this.native);
  final String id;
  final mobile.BarcodeFormat native;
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

class BarcodeScanner extends StatefulWidget {
  const BarcodeScanner({
    super.key,
    required this.onScan,
    this.onError,
    this.formats = const [
      BarcodeFormat.ean13,
      BarcodeFormat.upcA,
      BarcodeFormat.code128,
      BarcodeFormat.qrCode,
    ],
    this.continuous = false,
    this.dedupe = const Duration(milliseconds: 1500),
    this.interval = const Duration(milliseconds: 200),
    this.resolution = const Size(640, 480),
    this.detections,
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
  final Widget? preview;
  final DateTime Function() clock;
  @override
  State<BarcodeScanner> createState() => _ScannerState();
}

class _ScannerState extends State<BarcodeScanner> with WidgetsBindingObserver {
  mobile.MobileScannerController? controller;
  StreamSubscription<BarcodeScanResult>? subscription;
  String? last;
  DateTime? lastAt;
  bool stopped = false;
  ScannerError? error;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _connect();
  }

  void _connect() {
    last = null;
    lastAt = null;
    stopped = false;
    error = null;
    if (widget.detections != null) {
      subscription = widget.detections!.listen(_accept, onError: _fail);
    } else {
      controller = mobile.MobileScannerController(
        cameraResolution: widget.resolution,
        detectionTimeoutMs: widget.interval.inMilliseconds,
        formats: widget.formats.map((f) => f.native).toList(),
      )..addListener(_checkCamera);
    }
  }

  void _checkCamera() {
    final source = controller;
    if (source == null) return;
    final failure = source.value.error;
    if (failure != null)
      scheduleMicrotask(() {
        if (source == controller) _fail(failure);
      });
  }

  void _disconnect() {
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
        oldWidget.resolution != widget.resolution ||
        oldWidget.interval != widget.interval ||
        !listEquals(oldWidget.formats, widget.formats)) {
      _disconnect();
      _connect();
    }
  }

  void _fail(Object cause) {
    if (!mounted || stopped || error != null) return;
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
      _ => ScannerError.detectorFailure,
    };
    setState(() => error = code);
    unawaited(controller?.stop());
    unawaited(subscription?.cancel());
    widget.onError?.call((error: code, cause: cause));
  }

  void _accept(BarcodeScanResult scan) {
    if (!mounted ||
        stopped ||
        error != null ||
        !widget.formats.contains(scan.format) ||
        scan.value.isEmpty)
      return;
    final now = widget.clock();
    if (scan.value == last && now.difference(lastAt!) < widget.dedupe) return;
    last = scan.value;
    lastAt = now;
    if (!widget.continuous) {
      setState(() => stopped = true);
      unawaited(controller?.stop());
      unawaited(subscription?.cancel());
    }
    widget.onScan(scan);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (stopped ||
        error != null ||
        controller?.value.hasCameraPermission != true)
      return;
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
    return Semantics(
      container: true,
      label: t(
        'barcodeScanner.aria.region',
        defaultValue: 'Barcode scanner camera view',
      ),
      child: SizedBox.fromSize(
        size: widget.resolution,
        child: Column(
          children: [
            Expanded(
              child: stopped || error != null
                  ? const SizedBox.shrink()
                  : camera == null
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
                          if (format != null && item.rawValue != null)
                            _accept((format: format, value: item.rawValue!));
                        }
                      },
                    ),
            ),
            Semantics(
              liveRegion: true,
              child: error != null
                  ? Text(error!.message)
                  : stopped
                  ? Text(
                      t(
                        'barcodeScanner.status.stopped',
                        defaultValue: 'Scan complete',
                      ),
                    )
                  : camera == null
                  ? Text(scanning)
                  : ValueListenableBuilder(
                      valueListenable: camera,
                      builder: (_, state, _) => Text(
                        state.isRunning
                            ? scanning
                            : t(
                                'barcodeScanner.status.starting',
                                defaultValue: 'Starting camera…',
                              ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
