import 'dart:async';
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

  test('NFC supports formatTagId, isDeepLink, isNfcAvailable, permissions, writeText/writeUrl, erase, makeReadOnly, continuous scan, busy lock, and errors', () async {
    // Utilities
    expect(formatTagId('04a2b3c4'), '04:A2:B3:C4');
    expect(formatTagId('04:A2:B3'), '04:A2:B3');
    expect(isDeepLink('myapp://open/123'), isTrue);
    expect(isDeepLink('https://molecule.dev'), isFalse);
    expect(isDeepLink('http://example.com'), isFalse);

    // Unbonded-safe isNfcAvailable()
    reset();
    expect(await isNfcAvailable(), isFalse);

    // Custom permission states (denied, prompt, granted) & openSettings hook
    var currentPerm = NfcPermission.prompt;
    var openedSettings = 0;
    final hookedNfc = NativeNfc(
      checkPermission: ({required request}) async {
        if (request) currentPerm = NfcPermission.granted;
        return currentPerm;
      },
      openSettingsHandler: () async {
        openedSettings++;
        return true;
      },
    );
    bond(nfcBond, hookedNfc);
    expect(await hookedNfc.permission(), NfcPermission.prompt);
    expect(await isNfcAvailable(), isFalse);
    expect(await hookedNfc.isEnabled(), isFalse);
    expect(await hookedNfc.requestPermission(), NfcPermission.granted);
    expect(await isNfcAvailable(), isTrue);
    expect(await hookedNfc.isEnabled(), isTrue);
    expect(await hookedNfc.openSettings(), isTrue);
    expect(openedSettings, 1);

    currentPerm = NfcPermission.denied;
    expect(await hookedNfc.isAvailable(), isFalse);
    final deniedCaps = await hookedNfc.capabilities();
    expect(deniedCaps.supported, isTrue);
    expect(deniedCaps.enabled, isFalse);

    // Restore default NativeNfc bound to mock platform channel
    final defaultNfc = NativeNfc();
    bond(nfcBond, defaultNfc);

    // writeText, writeUrl, erase, makeReadOnly
    calls.clear();
    await defaultNfc.writeText('Hello NFC', language: 'en');
    expect(calls.map((c) => c.method), ['poll', 'writeNDEF', 'finish']);

    calls.clear();
    await defaultNfc.writeUrl('https://molecule.dev');
    expect(calls.map((c) => c.method), ['poll', 'writeNDEF', 'finish']);

    calls.clear();
    await defaultNfc.erase();
    expect(calls.map((c) => c.method), ['poll', 'writeNDEF', 'finish']);

    calls.clear();
    await defaultNfc.makeReadOnly();
    expect(calls.map((c) => c.method), ['poll', 'makeNdefReadOnly', 'finish']);

    // Continuous scan yields multiple tags until cancelled
    final twoTags = await defaultNfc.scan(continuous: true).take(2).toList();
    expect(twoTags, hasLength(2));

    // Busy lock prevents overlapping NFC sessions
    final pollCompleter = Completer<String>();
    messenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'poll') return pollCompleter.future;
      if (call.method == 'readNDEF') return jsonEncode(<Object>[]);
      return null;
    });
    final first = defaultNfc.scanOnce();
    await expectLater(defaultNfc.scanOnce(), throwsStateError);
    pollCompleter.complete(jsonEncode(tag));
    final emptyMsgTag = await first;
    expect(emptyMsgTag.message!.records, isEmpty);

    // Non-writable & non-lockable tag errors + disabled/unsupported platform states
    var availability = 'disabled';
    final readonlyTag = {
      ...tag,
      'ndefWritable': false,
      'ndefCanMakeReadOnly': false,
    };
    messenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'getNFCAvailability') return availability;
      if (call.method == 'poll') return jsonEncode(readonlyTag);
      return null;
    });
    expect(await defaultNfc.permission(), NfcPermission.disabled);
    expect(await defaultNfc.isEnabled(), isFalse);
    availability = 'not_supported';
    expect(await defaultNfc.permission(), NfcPermission.unsupported);
    expect((await defaultNfc.capabilities()).types, isEmpty);

    await expectLater(defaultNfc.writeText('blocked'), throwsStateError);
    await expectLater(defaultNfc.makeReadOnly(), throwsStateError);

    final writableNotLockable = {
      ...tag,
      'ndefWritable': true,
      'ndefCanMakeReadOnly': false,
    };
    messenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'poll') return jsonEncode(writableNotLockable);
      return null;
    });
    await expectLater(
      defaultNfc.writeText('no lock', lock: true),
      throwsStateError,
    );

    debugDefaultTargetPlatformOverride = TargetPlatform.linux;
    expect(await defaultNfc.permission(), NfcPermission.unsupported);
  });
}
