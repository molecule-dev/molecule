import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

void main() {
  final messenger =
      TestWidgetsFlutterBinding.ensureInitialized().defaultBinaryMessenger;
  const channel = MethodChannel('flutter_contacts');
  final calls = <MethodCall>[];
  setUp(() {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    calls.clear();
    bond(contactsBond, const NativeContacts());
    Map<dynamic, dynamic>? saved;
    messenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      switch (call.method) {
        case 'permissions.check':
          return 'notDetermined';
        case 'permissions.request':
          return 'limited';
        case 'crud.getAll':
          return [
            {'id': '1', 'displayName': 'Zoe'},
            {'id': '2', 'displayName': 'Amy'},
          ];
        case 'crud.create':
          saved = {...call.arguments['contact'] as Map, 'id': 'new'};
          return 'new';
        case 'crud.get':
          return saved;
        case 'crud.update':
          saved = call.arguments['contact'] as Map;
          return null;
        case 'crud.delete':
          saved = null;
          return null;
        default:
          throw StateError(call.method);
      }
    });
  });
  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    messenger.setMockMethodCallHandler(channel, null);
    reset();
  });
  test(
    'contacts format preferred phone, email, initials and display names',
    () {
      const c = Contact(
        name: Name(prefix: 'Dr', first: 'May', last: 'Ng'),
        phones: [
          Phone(number: '123'),
          Phone(number: '15550001234', isPrimary: true),
        ],
        emails: [
          Email(address: 'one@example.org'),
          Email(address: 'two@example.org', isPrimary: true),
        ],
      );
      expect(formatDisplayName(c), 'Dr May Ng');
      expect(getInitials(c), 'MN');
      expect(getInitials(const Contact(displayName: 'Ada van Doe')), 'AD');
      expect(getInitials(const Contact()), '??');
      expect(formatPhoneNumber(getPrimaryPhone(c)!), '+1 (555) 000-1234');
      expect(formatPhoneNumber(c.phones.first), '123');
      expect(getPrimaryEmail(c)!.address, 'two@example.org');
    },
  );
  test('contacts check permissions, forward filter and property projection and page after sorting', () async {
    final api = getProvider(contactsBond);
    expect(await api.permission(), ContactsPermission.prompt);
    expect(await api.permission(request: true), ContactsPermission.limited);
    final page = await api.getAll(
      query: 'a',
      fields: {ContactProperty.phone},
      limit: 1,
      offset: 1,
    );
    expect(page.single.id, '1');
    expect(calls.last.arguments['filter'], {'name': 'a'});
    expect(calls.last.arguments['properties'], contains('phone'));
    await expectLater(api.getAll(offset: -1), throwsArgumentError);
  });
  test('contacts create, read, reject identity changes, preserve phones on edits and delete via platform channel', () async {
    final api = getProvider(contactsBond);
    final created = await api.create(
      const Contact(
        name: Name(first: 'Lee'),
        phones: [Phone(number: '5551234567')],
      ),
    );
    expect(created.id, 'new');
    expect(created.name!.first, 'Lee');
    await expectLater(
      api.update('new', (c) => c.copyWith(id: 'different')),
      throwsArgumentError,
    );
    final updated = await api.update(
      'new',
      (c) => c.copyWith(name: const Name(first: 'Kim')),
    );
    expect(updated.name!.first, 'Kim');
    expect(updated.phones.single.number, '5551234567');
    expect(calls.where((e) => e.method == 'crud.update').length, 1);
    await api.delete('new');
    expect(await api.getById('new'), isNull);
  });
}
