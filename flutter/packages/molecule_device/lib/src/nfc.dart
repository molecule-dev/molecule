import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_nfc_kit/flutter_nfc_kit.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:ndef/ndef.dart' as ndef;
import 'package:permission_handler/permission_handler.dart' as permissions;

class NdefMessage {
  NdefMessage(Iterable<ndef.NDEFRecord> records)
    : records = List.unmodifiable(records);
  final List<ndef.NDEFRecord> records;
  factory NdefMessage.decode(Uint8List bytes) =>
      NdefMessage(ndef.decodeRawNdefMessage(bytes));
  Uint8List encode() => ndef.encodeNdefMessage(records);
  Iterable<ndef.TextRecord> get texts => records.whereType<ndef.TextRecord>();
  Iterable<ndef.UriRecord> get uris => records.whereType<ndef.UriRecord>();
  String? get text => texts.firstOrNull?.text;
  String? get uri => uris.firstOrNull?.uriString;
  static ndef.TextRecord textRecord(String text, {String language = 'en'}) =>
      ndef.TextRecord(text: text, language: language);
  static ndef.UriRecord uriRecord(String url) => ndef.UriRecord.fromString(url);
  static ndef.MimeRecord mimeRecord(String type, String data) =>
      ndef.MimeRecord(decodedType: type, payload: utf8.encode(data));
  static ndef.ExternalRecord externalRecord(
    String domain,
    String type,
    String data,
  ) => ndef.ExternalRecord(
    decodedType: '$domain:$type',
    payload: utf8.encode(data),
  );
}

typedef NfcTag = ({
  String id,
  List<String> technologies,
  int? capacity,
  bool? writable,
  bool? lockable,
  NdefMessage? message,
});

enum NfcPermission { granted, disabled, unsupported }

typedef NfcCapabilities = ({
  bool supported,
  bool enabled,
  bool canRead,
  bool canWrite,
  bool background,
  List<String> types,
});

abstract interface class NfcProvider {
  Future<NfcPermission> permission();
  Future<NfcCapabilities> capabilities();
  Future<bool> openSettings();
  Future<NfcTag> scanOnce({Duration? timeout, String? alert});
  Stream<NfcTag> scan({
    Duration? timeout,
    String? alert,
    bool continuous = false,
  });
  Future<void> write(NdefMessage message, {bool lock = false, String? alert});
  Future<void> erase();
  Future<void> makeReadOnly();
}

const nfcBond = Bond<NfcProvider>('nfc');

class NativeNfc implements NfcProvider {
  bool _busy = false;
  @override
  Future<NfcPermission> permission() async {
    if (kIsWeb ||
        ![
          TargetPlatform.android,
          TargetPlatform.iOS,
        ].contains(defaultTargetPlatform))
      return NfcPermission.unsupported;
    return switch (await FlutterNfcKit.nfcAvailability) {
      NFCAvailability.available => NfcPermission.granted,
      NFCAvailability.disabled => NfcPermission.disabled,
      NFCAvailability.not_supported => NfcPermission.unsupported,
    };
  }

  @override
  Future<NfcCapabilities> capabilities() async {
    final state = await permission();
    final enabled = state == NfcPermission.granted,
        supported = state != NfcPermission.unsupported;
    return (
      supported: supported,
      enabled: enabled,
      canRead: enabled,
      canWrite: enabled,
      background: false,
      types: supported ? ['ISO14443A', 'ISO14443B', 'ISO15693'] : <String>[],
    );
  }

  @override
  Future<bool> openSettings() => permissions.openAppSettings();
  Future<T> _session<T>(
    Future<T> Function(NFCTag) action, {
    Duration? timeout,
    String? alert,
  }) async {
    if (_busy) throw StateError('NFC reader busy');
    _busy = true;
    try {
      final tag = await FlutterNfcKit.poll(
        timeout: timeout,
        iosAlertMessage:
            alert ??
            t('nfc.scan', defaultValue: 'Hold the device near the tag'),
      );
      return await action(tag);
    } finally {
      try {
        await FlutterNfcKit.finish();
      } finally {
        _busy = false;
      }
    }
  }

  @override
  Future<NfcTag> scanOnce({Duration? timeout, String? alert}) => _session(
    (tag) async => (
      id: tag.id,
      technologies: [tag.type.name, tag.standard, ?tag.ndefType],
      capacity: tag.ndefCapacity,
      writable: tag.ndefWritable,
      lockable: tag.ndefCanMakeReadOnly,
      message: tag.ndefAvailable == true
          ? NdefMessage(await FlutterNfcKit.readNDEFRecords())
          : null,
    ),
    timeout: timeout,
    alert: alert,
  );
  @override
  Stream<NfcTag> scan({
    Duration? timeout,
    String? alert,
    bool continuous = false,
  }) async* {
    do {
      yield await scanOnce(timeout: timeout, alert: alert);
    } while (continuous);
  }

  @override
  Future<void> write(NdefMessage message, {bool lock = false, String? alert}) =>
      _session((tag) async {
        if (tag.ndefWritable != true) throw StateError('Tag is not writable');
        if (lock && tag.ndefCanMakeReadOnly != true)
          throw StateError('Tag cannot be locked');
        if (tag.ndefCapacity != null &&
            message.encode().length > tag.ndefCapacity!)
          throw ArgumentError('Message exceeds tag capacity');
        await FlutterNfcKit.writeNDEFRecords(message.records);
        if (lock) await FlutterNfcKit.makeNdefReadOnly();
      }, alert: alert);
  @override
  Future<void> erase() => write(NdefMessage([ndef.NDEFRecord()]));
  @override
  Future<void> makeReadOnly() => _session((tag) async {
    if (tag.ndefCanMakeReadOnly != true)
      throw StateError('Tag cannot be locked');
    await FlutterNfcKit.makeNdefReadOnly();
  });
}
