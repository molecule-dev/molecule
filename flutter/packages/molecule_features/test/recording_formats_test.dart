import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/src/recording.dart';

void main() {
  test('Browser recordings keep container type, bytes and a matching filename even with codec parameters', () async {
    for (final entry in {
      'audio/aac': 'aac',
      'audio/mp4': 'm4a',
      'audio/ogg': 'ogg',
      'audio/webm;codecs=opus': 'webm',
      'audio/mpeg': 'mp3',
      'audio/wav': 'wav',
    }.entries) {
      final audio = AudioRecording(
        Uint8List.fromList([1, 2]),
        const Duration(seconds: 2),
        mimeType: entry.key,
      );
      expect(audio.file.name, 'recording.${entry.value}');
      expect(audio.file.mimeType, entry.key);
      expect(await audio.file.readAsBytes(), [1, 2]);
    }
    expect(recordingFilename('audio/other'), 'recording');
  });
}
