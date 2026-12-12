import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

void main() {
  final messenger =
      TestWidgetsFlutterBinding.ensureInitialized().defaultBinaryMessenger;
  const channel = MethodChannel('flutter_nfc_kit/method');
  final calls = <MethodCall>[];
  final tag = {
    'id': 'demo',
    'type': 'iso7816',
    'standard': 'ISO',
    'ndefAvailable': true,
    'ndefWritable': true,
    'ndefCanMakeReadOnly': true,
    'ndefCapacity': 256,
  };
  setUp(() {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    calls.clear();
    bond(nfcBond, NativeNfc());
    messenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      return switch (call.method) {
        'getNFCAvailability' => 'available',
        'poll' => jsonEncode(tag),
        'readNDEF' => jsonEncode([
          {
            'identifier': '',
            'type': '54',
            'payload': '02656e4869',
            'typeNameFormat': 'nfcWellKnown',
          },
        ]),
        _ => null,
      };
    });
  });
  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    messenger.setMockMethodCallHandler(channel, null);
    reset();
  });
  test(
    'NFC encodes and decodes UTF-8, URI, MIME and external record payloads',
    () {
      final message = NdefMessage([
        NdefMessage.textRecord('Café', language: 'fr'),
        NdefMessage.uriRecord('https://example.org/'),
        NdefMessage.mimeRecord('text/plain', 'body'),
        NdefMessage.externalRecord('example.org', 'custom', 'event'),
      ]);
      final decoded = NdefMessage.decode(message.encode());
      expect(decoded.text, 'Café');
      expect(decoded.texts.single.language, 'fr');
      expect(decoded.uri, 'https://example.org/');
      expect(decoded.records[2].decodedType, 'text/plain');
      expect(utf8.decode(decoded.records.last.payload!), 'event');
      expect(decoded.records.last.decodedType, 'example.org:custom');
    },
  );
  test('NFC checks availability, passes polling options and closes the reader after decoding', () async {
    final nfc = getProvider(nfcBond);
    expect((await nfc.capabilities()).canRead, isTrue);
    final result = await nfc
        .scan(timeout: const Duration(seconds: 3), alert: 'Read')
        .single;
    expect(result.message!.text, 'Hi');
    expect(result.id, 'demo');
    expect(result.writable, isTrue);
    expect(calls.map((e) => e.method), [
      'getNFCAvailability',
      'poll',
      'readNDEF',
      'finish',
    ]);
    expect(calls[1].arguments['timeout'], 3000);
    expect(calls[1].arguments['iosAlertMessage'], 'Read');
  });
  test('NFC rejects oversized writes, closes failed sessions and locks only after successful write', () async {
    final nfc = getProvider(nfcBond);
    await expectLater(
      nfc.write(NdefMessage([NdefMessage.textRecord('x' * 300)]), lock: true),
      throwsArgumentError,
    );
    expect(calls.map((e) => e.method), ['poll', 'finish']);
    calls.clear();
    await nfc.write(NdefMessage([NdefMessage.textRecord('hello')]), lock: true);
    expect(calls.map((e) => e.method), [
      'poll',
      'writeNDEF',
      'makeNdefReadOnly',
      'finish',
    ]);
    expect(calls[1].arguments['data'], contains('68656c6c6f'));
  });
}
