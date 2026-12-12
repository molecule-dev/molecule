import 'dart:typed_data';

import 'package:cross_file/cross_file.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  test('File picker forwards native selection constraints and preserves order and rejected files on request', () async {
    final files = [
      for (final name in ['a.txt', 'b.PNG', 'c.png'])
        DroppedFile(
          XFile.fromData(
            Uint8List.fromList([7]),
            name: name,
            path: '/tmp/$name',
          ),
        ),
    ];
    final requests = <(FileType, List<String>?, bool)>[];
    final picker = NativeFileSelection(
      open: (type, extensions, multiple) async {
        requests.add((type, extensions, multiple));
        return files;
      },
    );
    final selected = await picker.pickFiles(accept: '.PNG');
    expect(requests.single.$1, FileType.custom);
    expect(requests.single.$2, ['png']);
    expect(requests.single.$3, isFalse);
    expect(selected.single.name, 'b.PNG');
    expect(await selected.first.readAsBytes(), [7]);
    final many = await picker.pickFiles(accept: 'image/*', multiple: true);
    expect(requests.last.$1, FileType.image);
    expect(requests.last.$3, isTrue);
    expect(many.map((file) => file.name), ['b.PNG', 'c.png']);
    expect(
      await picker.pickFiles(
        accept: '.txt',
        multiple: true,
        includeRejected: true,
      ),
      files,
    );
    expect(await picker.pickFiles(accept: 'audio/*'), isEmpty);
  });
  test('File picker cancellation is empty and platform failures preserve the cause', () async {
    expect(
      await NativeFileSelection(open: (_, _, _) async => []).pickFiles(),
      isEmpty,
    );
    final error = StateError('permission');
    await expectLater(
      NativeFileSelection(open: (_, _, _) async => throw error).pickFiles(),
      throwsA(isA<I18nError>().having((e) => e.cause, 'cause', same(error))),
    );
  });
}
