import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('Worker configuration serializes literal revisions and deduplicates scoped public assets', () {
    final source = buildServiceWorker(
      revision: '1";\n',
      assets: ['index.html', 'main.dart.js', 'main.dart.js'],
      maxImages: 2,
      imageExtensions: ['PNG'],
    );
    final config = jsonDecode(
      source
          .split('\n')
          .first
          .substring('const config = '.length)
          .replaceFirst(RegExp(r';$'), ''),
    );
    expect(config['revision'], '1";\n');
    expect(config['assets'], ['index.html', 'main.dart.js']);
    expect(config['extensions'], ['png']);
    expect(config['maxImages'], 2);
  });
  test(
    'Worker rejects URLs outside its scope, API precaching and invalid limits',
    () {
      for (final path in [
        '../main.js',
        'https://example.com/index.html',
        '//example.org/file',
        '/api/users',
        'api/users',
        '%2e%2e/private',
        'a\\b',
      ]) {
        expect(
          () => buildServiceWorker(revision: '1', assets: [path]),
          throwsArgumentError,
          reason: path,
        );
      }
      expect(
        () => buildServiceWorker(revision: '1', assets: [], maxImages: -1),
        throwsRangeError,
      );
    },
  );
}
