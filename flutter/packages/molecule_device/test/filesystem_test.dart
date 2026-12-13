import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';
import 'package:molecule_device/native_filesystem.dart';

void main() {
  late Directory temp, data, cache;
  late FilesystemProvider fs;
  setUp(() async {
    temp = await Directory.systemTemp.createTemp('molecule-files');
    addTearDown(() async {
      reset();
      await temp.delete(recursive: true);
    });
    data = await Directory('${temp.path}/data').create();
    cache = await Directory('${temp.path}/cache').create();
    bond(
      filesystemBond,
      NativeFilesystem(
        areas: {
          FileArea.data: () async => data,
          FileArea.cache: () async => cache,
        },
      ),
    );
    fs = getProvider(filesystemBond);
  });
  test('native files round trip text, bytes, metadata, directories and hidden entries', () async {
    await fs.writeFile('docs/a.txt', 'سلام', recursive: true);
    await fs.appendFile('docs/a.txt', '!', encoding: FileEncoding.ascii);
    expect(await fs.readFile('docs/a.txt'), 'سلام!');
    await fs.writeFileFromBlob('docs/.bin', [0, 255, 42]);
    expect(
      await fs.readFile('docs/.bin', encoding: FileEncoding.base64),
      'AP8q',
    );
    await fs.writeFile('copy', 'AP8q', encoding: FileEncoding.base64);
    expect(await fs.readFileAsBlob('copy'), [0, 255, 42]);
    final info = (await fs.readdir('docs')).single;
    expect(info.isFile, isTrue);
    expect(info.name, 'a.txt');
    expect(info.mimeType, 'text/plain');
    expect(info.size, 9);
    expect(info.uri, await fs.getUri(info.path));
    expect((await fs.readdir('docs', includeHidden: true)), hasLength(2));
    expect((await fs.stat('docs')).isDirectory, isTrue);
    expect((await fs.getCapabilities()).directories, {
      FileArea.cache,
      FileArea.data,
    });
    if (Platform.isLinux || Platform.isMacOS)
      expect(await fs.getAvailableSpace(), greaterThan(0));
    await fs.rmdir('docs', recursive: true);
    expect(await fs.exists('docs/a.txt'), isFalse);
  });
  test(
    'cross-directory move preserves originals on conflicts and rejects escapes',
    () async {
      await fs.mkdir('nested', area: FileArea.cache);
      await fs.writeFile('original', 'safe');
      await fs.copy('original', 'nested/item', toArea: FileArea.cache);
      await fs.writeFile('original', 'changed');
      await expectLater(
        fs.move('original', 'nested/item', toArea: FileArea.cache),
        throwsA(isA<FileSystemException>()),
      );
      expect(await fs.readFile('nested/item', area: FileArea.cache), 'safe');
      expect(await fs.exists('original'), isTrue);
      await expectLater(
        fs.move('original', 'original', overwrite: true),
        throwsArgumentError,
      );
      await fs.move(
        'original',
        'nested/item',
        toArea: FileArea.cache,
        overwrite: true,
      );
      expect(await fs.exists('original'), isFalse);
      expect(await fs.readFile('nested/item', area: FileArea.cache), 'changed');
      for (final path in [
        '../cache/nested/item',
        'a/../../cache',
        '/abs',
        'C:/abs',
        r'..\cache',
        '.',
        '',
      ]) {
        await expectLater(fs.writeFile(path, 'x'), throwsArgumentError);
      }
      await expectLater(fs.rmdir('.', recursive: true), throwsArgumentError);
      if (!Platform.isWindows) {
        await Link('${data.path}/via').create(cache.path);
        await expectLater(
          fs.readFile('via/nested/item'),
          throwsA(isA<FileSystemException>()),
        );
        await expectLater(
          fs.writeFile('via/other', 'x'),
          throwsA(isA<FileSystemException>()),
        );
        expect(await fs.exists('other', area: FileArea.cache), isFalse);
      }
      await fs.deleteFile('nested/item', area: FileArea.cache);
      await fs.rmdir('nested', area: FileArea.cache);
    },
  );
  test('file type filters combine accepted extensions, MIME families and byte limits', () {
    const files = [
      (name: 'photo.JPG', size: 10, type: 'image/jpeg'),
      (name: 'book.pdf', size: 5, type: 'application/pdf'),
      (name: 'big.png', size: 11, type: 'image/png'),
    ];
    final picked = filterPickedFiles(
      files,
      accept: ' .PDF, image/* ',
      multiple: true,
      maxSize: 10,
    );
    expect(picked.accepted, files.take(2));
    expect(picked.rejected, [files.last]);
    expect(filterPickedFiles(files, accept: '*/*').accepted, [files.first]);
    expect(formatFileSize(1536), '1.5 KB');
    expect(getBasename('a/b.tar.gz'), 'b.tar');
    expect(getDirname('a/b.tar.gz'), 'a');
    expect(joinPath(['/a/', '/b/']), '/a/b');
    expect(getMimeType('foo.ts'), 'text/typescript');
  });
}
