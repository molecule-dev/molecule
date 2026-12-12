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

  test('contacts search across name/email/phone/org, capabilities, openSettings, pick, sorting, permissions, and missing-contact errors', () async {
    var permResponse = 'granted';
    var openedSettings = 0;
    final fixture = <Map<String, Object?>>[
      {
        ...const Contact(
          id: 'c1',
          displayName: 'Ada Lovelace',
          name: Name(first: 'Ada', last: 'Lovelace'),
          phones: [Phone(number: '+1 (555) 111-2222', isPrimary: true)],
          emails: [Email(address: 'ada@analytical.org')],
          organizations: [
            Organization(
              name: 'Engine Labs',
              jobTitle: 'Architect',
              departmentName: 'R&D',
            ),
          ],
        ).toJson(),
        'android': {'lastUpdatedTimestamp': 200},
      },
      {
        ...const Contact(
          id: 'c2',
          displayName: 'Grace Hopper',
          name: Name(first: 'Grace', last: 'Hopper'),
          phones: [Phone(number: '555-999-8888')],
          emails: [Email(address: 'grace@navy.mil')],
          organizations: [
            Organization(name: 'Compiler Corp', jobTitle: 'Admiral'),
          ],
        ).toJson(),
        'android': {'lastUpdatedTimestamp': 100},
      },
    ];
    messenger.setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      return switch (call.method) {
        'permissions.check' => permResponse,
        'permissions.request' => permResponse,
        'permissions.openSettings' => () {
          openedSettings++;
          return null;
        }(),
        'crud.getAll' => fixture,
        'crud.get' => null,
        _ => throw StateError(call.method),
      };
    });

    final api = getProvider(contactsBond);

    // search across name, email, phone digits, and organization/jobTitle
    expect((await api.search('lovelace')).single.id, 'c1');
    expect((await api.search('navy.mil')).single.id, 'c2');
    expect((await api.search('5551112222')).single.id, 'c1');
    expect((await api.search('compiler')).single.id, 'c2');
    expect((await api.search('r&d')).single.id, 'c1');
    expect(await api.search('no-such-person'), isEmpty);

    // sorting by created, modified, descending, and pagination limits
    final byModifiedAsc = await api.getAll(sort: ContactSort.modified);
    expect(byModifiedAsc.map((c) => c.id), ['c2', 'c1']);
    final byModifiedDesc = await api.getAll(
      sort: ContactSort.modified,
      descending: true,
    );
    expect(byModifiedDesc.map((c) => c.id), ['c1', 'c2']);
    final byCreatedDesc = await api.getAll(
      sort: ContactSort.created,
      descending: true,
    );
    expect(byCreatedDesc.map((c) => c.id), ['c2', 'c1']);
    expect(await api.getAll(limit: 0), isEmpty);
    await expectLater(api.getAll(limit: -1), throwsArgumentError);
    await expectLater(api.search('a', offset: -1), throwsArgumentError);

    // capabilities & maxResults across permission states + unsupported platform
    var caps = await api.capabilities();
    expect(caps.supported, isTrue);
    expect(caps.canRead, isTrue);
    expect(caps.canWrite, isTrue);
    expect(caps.hasPicker, isTrue);
    expect(caps.supportsPhotos, isTrue);
    expect(caps.maxResults, isNull);

    permResponse = 'denied';
    expect(await api.permission(), ContactsPermission.denied);
    caps = await api.capabilities();
    expect(caps.canRead, isFalse);
    expect(caps.canWrite, isFalse);

    debugDefaultTargetPlatformOverride = TargetPlatform.linux;
    expect(await api.permission(), ContactsPermission.unsupported);
    expect((await api.capabilities()).supported, isFalse);
    debugDefaultTargetPlatformOverride = TargetPlatform.android;

    // openSettings, getById miss, update missing
    await api.openSettings();
    expect(openedSettings, 1);
    expect(await api.getById('missing'), isNull);
    await expectLater(api.update('missing', (c) => c), throwsStateError);

    // pick single, multiple with deduplication, and cancel
    final queue = <Contact?>[
      const Contact(id: 'p1', displayName: 'One'),
      const Contact(id: 'p1', displayName: 'One'),
      const Contact(id: 'p2', displayName: 'Two'),
      null,
    ];
    final pickerContacts = NativeContacts(
      pickContact: ({properties}) async =>
          queue.isEmpty ? null : queue.removeAt(0),
    );
    final single = await pickerContacts.pick();
    expect(single.map((c) => c.id), ['p1']);
    final multi = await pickerContacts.pick(multiple: true);
    expect(multi.map((c) => c.id), ['p1', 'p2']);

    // Formatter edge cases
    expect(formatDisplayName(const Contact()), 'Unknown');
    expect(formatDisplayName(const Contact(displayName: 'Direct')), 'Direct');
    expect(getInitials(const Contact(displayName: 'Solo')), 'SO');
    expect(
      formatPhoneNumber(const Phone(number: '5551234567')),
      '(555) 123-4567',
    );
    expect(getPrimaryPhone(const Contact()), isNull);
    expect(getPrimaryEmail(const Contact()), isNull);
  });
}
