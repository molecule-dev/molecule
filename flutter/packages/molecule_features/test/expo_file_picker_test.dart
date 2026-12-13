import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

class _FakeDocBackend implements ExpoDocumentBackend {
  ExpoDocumentPickResult result = const ExpoDocumentPickResult();
  final infos = <String, ExpoFileInfo>{};
  final base64ByUri = <String, String>{};
  List<String>? lastTypes;
  bool? lastMultiple;
  bool? lastCopy;
  int infoCalls = 0;
  int readCalls = 0;
  Object? throwOnPick;
  Object? throwOnInfo;

  @override
  Future<ExpoDocumentPickResult> getDocument({
    required List<String> type,
    required bool multiple,
    required bool copyToCacheDirectory,
  }) async {
    lastTypes = type;
    lastMultiple = multiple;
    lastCopy = copyToCacheDirectory;
    if (throwOnPick != null) throw throwOnPick!;
    return result;
  }

  @override
  Future<ExpoFileInfo> getInfo(String uri) async {
    infoCalls++;
    if (throwOnInfo != null) throw throwOnInfo!;
    return infos[uri] ?? const ExpoFileInfo(exists: false);
  }

  @override
  Future<String> readBase64(String uri) async {
    readCalls++;
    return base64ByUri[uri] ?? '';
  }
}

void main() {
  test('expoChooserTypes normalizes pure MIME rules and broadens extensions or wildcards', () {
    expect(expoChooserTypes(null), ['*/*']);
    expect(expoChooserTypes('  '), ['*/*']);
    expect(expoChooserTypes('Image/PNG, audio/*'), ['image/png', 'audio/*']);
    expect(expoChooserTypes('.PDF'), ['*/*']);
    expect(expoChooserTypes('image/*, .pdf'), ['*/*']);
    expect(expoChooserTypes('application/*'), ['*/*']);
    expect(expoChooserTypes('image/png, *'), ['*/*']);
  });

  test('ExpoFilePicker handles cancel, lazy Base64 reads, size stat, unknown MIME and filtering', () async {
    final backend = _FakeDocBackend();
    final picker = ExpoFilePicker(backend);

    backend.result = const ExpoDocumentPickResult(canceled: true);
    expect(await picker.pickFiles(accept: 'image/png'), isEmpty);
    expect(backend.infoCalls, 0);
    expect(backend.readCalls, 0);
    expect(backend.lastCopy, isTrue);

    backend.result = const ExpoDocumentPickResult(
      assets: [
        ExpoDocumentAsset(
          uri: 'file:///cache/caf%C3%A9.png',
          name: 'café shot.png',
          size: 0,
          mimeType: 'image/png',
        ),
        ExpoDocumentAsset(
          uri: 'file:///cache/doc.bin',
          name: 'doc.bin',
          mimeType: '',
        ),
      ],
    );
    backend.infos['file:///cache/doc.bin'] = const ExpoFileInfo(
      exists: true,
      size: 12,
    );
    backend.base64ByUri['file:///cache/caf%C3%A9.png'] = base64Encode([
      1,
      2,
      3,
    ]);

    // '*/*' rejects empty MIME, '*' accepts it
    final strict = await picker.pickFiles(accept: '*/*', multiple: true);
    expect(strict.map((f) => f.name), ['café shot.png']);
    expect(backend.infoCalls, 1);
    expect(backend.readCalls, 0);

    final all = await picker.pickFiles(accept: '*', multiple: true);
    expect(all.map((f) => f.name), ['café shot.png', 'doc.bin']);
    expect(all.last.type, '');
    expect(all.last.multipartDescriptor().type, 'application/octet-stream');
    expect(backend.readCalls, 0);

    final bytes = await all.first.readBytes();
    expect(bytes, Uint8List.fromList([1, 2, 3]));
    expect(backend.readCalls, 1);

    final rejectedKept = await picker.pickFiles(
      accept: 'application/pdf',
      multiple: true,
      includeRejected: true,
    );
    expect(rejectedKept.length, 2);
  });

  test('ExpoFilePicker wraps chooser/stat failures and missing cached files in I18nError', () async {
    final backend = _FakeDocBackend();
    final picker = ExpoFilePicker(backend);

    backend.result = const ExpoDocumentPickResult(
      assets: [ExpoDocumentAsset(uri: 'file:///missing', name: 'a.txt')],
    );
    await expectLater(
      () => picker.pickFiles(),
      throwsA(
        isA<I18nError>().having(
          (e) => e.key,
          'key',
          'filePicker.error.cachedFileUnavailable',
        ),
      ),
    );

    backend.throwOnPick = StateError('dialog failed');
    await expectLater(
      () => picker.pickFiles(),
      throwsA(
        isA<I18nError>().having((e) => e.key, 'key', 'filePicker.error.pick'),
      ),
    );
  });
}
