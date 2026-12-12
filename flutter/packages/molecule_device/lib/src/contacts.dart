import 'package:flutter/foundation.dart';
import 'package:flutter_contacts/flutter_contacts.dart';
import 'package:molecule_core/molecule_core.dart';

export 'package:flutter_contacts/flutter_contacts.dart'
    show
        Contact,
        Name,
        Phone,
        Email,
        ContactProperty,
        Address,
        Organization,
        Event,
        Note,
        Website;

String formatDisplayName(Contact contact) {
  final name = contact.name;
  if (contact.displayName?.isNotEmpty == true) return contact.displayName!;
  final value = [
    name?.prefix,
    name?.first,
    name?.middle,
    name?.last,
    name?.suffix,
  ].whereType<String>().where((s) => s.isNotEmpty).join(' ');
  return value.isEmpty ? t('contacts.unknown', defaultValue: 'Unknown') : value;
}

Phone? getPrimaryPhone(Contact c) =>
    c.phones.where((p) => p.isPrimary == true).firstOrNull ??
    c.phones.firstOrNull;
Email? getPrimaryEmail(Contact c) =>
    c.emails.where((e) => e.isPrimary == true).firstOrNull ??
    c.emails.firstOrNull;
String formatPhoneNumber(Phone phone) {
  final digits = phone.number.replaceAll(RegExp(r'\D'), '');
  final country = digits.length == 11 && digits.startsWith('1');
  if (!country && digits.length != 10) return phone.number;
  final number = country ? digits.substring(1) : digits;
  return '${country ? "+1 " : ""}(${number.substring(0, 3)}) ${number.substring(3, 6)}-${number.substring(6)}';
}

String getInitials(Contact c) {
  final first = c.name?.first ?? '', last = c.name?.last ?? '';
  if (first.isNotEmpty && last.isNotEmpty)
    return (first[0] + last[0]).toUpperCase();
  final name = c.displayName?.trim() ?? '';
  if (name.isEmpty) return '??';
  final parts = name.split(RegExp(r'\s+'));
  return (parts.length > 1
          ? parts.first[0] + parts.last[0]
          : String.fromCharCodes(name.runes.take(2)))
      .toUpperCase();
}

enum ContactsPermission { granted, limited, prompt, denied, unsupported }

enum ContactSort { name, modified }

typedef ContactsCapabilities = ({
  bool supported,
  bool canRead,
  bool canWrite,
  bool hasPicker,
  bool supportsPhotos,
});

abstract interface class ContactsProvider {
  Future<ContactsPermission> permission({bool request = false});
  Future<void> openSettings();
  Future<ContactsCapabilities> capabilities();
  Future<List<Contact>> getAll({
    String? query,
    Set<ContactProperty>? fields,
    ContactSort sort,
    bool descending,
    int offset,
    int? limit,
  });
  Future<Contact?> getById(String id);
  Future<Contact> create(Contact value);
  Future<Contact> update(String id, Contact Function(Contact previous) edit);
  Future<void> delete(String id);
  Future<List<Contact>> pick({Set<ContactProperty>? fields, bool multiple});
}

const contactsBond = Bond<ContactsProvider>('contacts');

class NativeContacts implements ContactsProvider {
  const NativeContacts();
  bool get supported =>
      !kIsWeb &&
      [
        TargetPlatform.android,
        TargetPlatform.iOS,
      ].contains(defaultTargetPlatform);
  @override
  Future<ContactsPermission> permission({bool request = false}) async {
    if (!supported) return ContactsPermission.unsupported;
    final api = FlutterContacts.permissions;
    final status = request
        ? await api.request(PermissionType.readWrite)
        : await api.check(PermissionType.readWrite);
    return switch (status) {
      PermissionStatus.granted => ContactsPermission.granted,
      PermissionStatus.limited => ContactsPermission.limited,
      PermissionStatus.notDetermined => ContactsPermission.prompt,
      _ => ContactsPermission.denied,
    };
  }

  @override
  Future<void> openSettings() => FlutterContacts.permissions.openSettings();
  @override
  Future<ContactsCapabilities> capabilities() async {
    final status = await permission();
    final allowed =
        status == ContactsPermission.granted ||
        status == ContactsPermission.limited;
    return (
      supported: supported,
      canRead: allowed,
      canWrite: allowed,
      hasPicker: supported,
      supportsPhotos: supported,
    );
  }

  @override
  Future<List<Contact>> getAll({
    String? query,
    Set<ContactProperty>? fields,
    ContactSort sort = ContactSort.name,
    bool descending = false,
    int offset = 0,
    int? limit,
  }) async {
    if (offset < 0 || limit != null && limit < 0)
      throw ArgumentError('Invalid page');
    final properties = {
      ...fields ?? ContactProperties.allProperties,
      if (sort == ContactSort.modified) ContactProperty.timestamp,
    };
    final rows = await FlutterContacts.getAll(
      properties: properties,
      filter: query?.isNotEmpty == true ? ContactFilter.name(query!) : null,
    );
    final ordered = rows.toList()
      ..sort((a, b) {
        final comparison = sort == ContactSort.name
            ? formatDisplayName(a)
                  .toLowerCase()
                  .compareTo(formatDisplayName(b).toLowerCase())
            : (a.android?.lastUpdatedTimestamp ?? 0).compareTo(
                b.android?.lastUpdatedTimestamp ?? 0,
              );
        return descending ? -comparison : comparison;
      });
    return ordered.skip(offset).take(limit ?? ordered.length).toList();
  }

  @override
  Future<Contact?> getById(String id) =>
      FlutterContacts.get(id, properties: ContactProperties.all);
  Future<Contact> _require(String id) async =>
      await getById(id) ?? (throw StateError('Contact not found'));
  @override
  Future<Contact> create(Contact value) async =>
      _require(await FlutterContacts.create(value));
  @override
  Future<Contact> update(
    String id,
    Contact Function(Contact previous) edit,
  ) async {
    final next = edit(await _require(id));
    if (next.id != id) throw ArgumentError('Cannot change contact identity');
    await FlutterContacts.update(next);
    return _require(id);
  }

  @override
  Future<void> delete(String id) => FlutterContacts.delete(id);
  @override
  Future<List<Contact>> pick({
    Set<ContactProperty>? fields,
    bool multiple = false,
  }) async {
    final results = <Contact>[];
    do {
      final picked = await FlutterContacts.native.showPicker(
        properties: fields ?? ContactProperties.allProperties,
      );
      if (picked == null) break;
      if (results.every((c) => c.id != picked.id)) results.add(picked);
    } while (multiple);
    return results;
  }
}
