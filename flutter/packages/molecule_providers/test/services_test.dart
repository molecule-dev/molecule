import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';
import 'package:sembast/sembast_memory.dart';

void main() {
  test('query cache canonicalizes, deduplicates, expires, and fences stale responses', () async {
    var now = DateTime.utc(2026);
    final cache = QueryCache(clock: () => now);
    final load = Completer<int>();
    const key = [
      'a',
      {'x': 1, 'y': 2},
    ];
    const equivalent = [
      'a',
      {'y': 2, 'x': 1},
    ];
    final first = cache.fetch(key, () => load.future);
    final second = cache.fetch(equivalent, () async => 2);
    cache.invalidate(['a']);
    expect(await cache.fetch(key, () async => 3), 3);
    load.complete(1);
    expect(await first, 1);
    expect(await second, 1);
    expect(cache.peek<int>(equivalent), 3);
    now = now.add(const Duration(minutes: 5));
    expect(cache.peek<int>(key), isNull);
    await expectLater(
      cache.fetch<int>(key, () async => throw StateError('failed')),
      throwsStateError,
    );
    expect(await cache.fetch(key, () async => 4), 4);
    cache.invalidate(['b']);
    expect(cache.peek<int>(key), 4);
    cache.invalidate();
    expect(cache.peek<int>(key), isNull);
  });

  test('form validation prevents stale submission and handles asynchronous cross-field errors', () async {
    final completion = Completer<String?>();
    final form = const ReactiveFormsProvider().create(
      {'email': '', 'confirm': ''},
      {
        'email': const ValidationSchema(required: true, email: true),
        'confirm': ValidationSchema(
          required: true,
          custom: (value, values) =>
              value == values['email'] ? completion.future : 'mismatch',
        ),
      },
    );
    final saved = <FormValues>[];
    Future<void> save(FormValues values) async {
      saved.add(values);
    }

    expect(await form.submit(save), isFalse);
    expect(form.errors['email'], 'This field is required');
    form.setValue('email', 'wrong');
    expect(await form.validate(), isFalse);
    expect(form.errors['email'], 'Invalid email address');
    form.setValue('email', 'name@example.org');
    form.setValue('confirm', 'name@example.org');
    final pending = form.submit(save);
    await Future<void>.delayed(Duration.zero);
    expect(form.submitting, isTrue);
    expect(await form.submit(save), isFalse);
    form.setValue('confirm', 'different');
    completion.complete(null);
    expect(await pending, isFalse);
    expect(await form.submit(save), isFalse);
    expect(form.errors['confirm'], 'mismatch');
    expect(saved, isEmpty);
    form.setValue('confirm', 'name@example.org');
    expect(await form.submit(save), isTrue);
    expect(saved.single, form.values);
    expect(form.dirty, isTrue);
    form.reset();
    expect(form.dirty, isFalse);
    expect(form.touched, isEmpty);
    form.dispose();
  });

  test('local document database rolls back failed transactions', () async {
    final provider = DocumentDatabaseProvider(
      factory: newDatabaseFactoryMemory(),
    );
    final db = await provider.open('account');
    final key = StoreRef<String, int>('counter').record('value');
    await key.put(db, 1);
    await expectLater(
      db.transaction((tx) async {
        await key.put(tx, 2);
        throw StateError('cancel');
      }),
      throwsStateError,
    );
    expect(await key.get(db), 1);
    await db.close();
    await provider.destroy('account');
  });

  test('blob writes copy bytes, persist across reopen, enforce keys and report usage', () async {
    final provider = DocumentBlobStoreProvider(
      databases: DocumentDatabaseProvider(factory: newDatabaseFactoryMemory()),
    );
    final store = await provider.open('account');
    final bytes = Uint8List.fromList([0, 2, 255]);
    expect(await store.put('a', bytes), 3);
    bytes[1] = 0;
    expect(await store.get('a'), [0, 2, 255]);
    await expectLater(store.put('é' * 51, bytes), throwsArgumentError);
    await expectLater(store.put('', bytes), throwsArgumentError);
    await store.close();
    final reopened = await provider.open('account');
    expect(await reopened.has('a'), isTrue);
    expect(await (await reopened.stream('a'))!.single, [0, 2, 255]);
    await reopened.put('b', Uint8List(20));
    expect(await reopened.usage(), (count: 2, bytes: 23));
    expect(await reopened.delete('a'), isTrue);
    expect(await reopened.delete('a'), isFalse);
    await reopened.destroy();
    final empty = await provider.open('account');
    expect(await empty.usage(), (count: 0, bytes: 0));
    await empty.destroy();
  });

  test('telemetry gates analytics, isolates identities, and redacts recursive credentials', () async {
    final output = <Properties>[];
    final telemetry = Telemetry(sink: output.add);
    await telemetry.identify('declined');
    await telemetry.track('ignored');
    await telemetry.log(LogLevel.debug, 'hidden');
    expect(output, isEmpty);
    telemetry.analyticsEnabled = true;
    await telemetry.page('/account?secret=hidden');
    expect(output.single['path'], '/account');
    expect(output.single.containsKey('userId'), isFalse);
    await telemetry.identify('first');
    final data = <String, Object?>{
      'nested': [
        {'accessToken': 'hidden'},
      ],
    };
    data['loop'] = data;
    await telemetry.track('event', properties: data);
    expect(output.last['userId'], 'first');
    expect(output.last['properties'], {
      'nested': [
        {'accessToken': '[REDACTED]'},
      ],
      'loop': '[Circular]',
    });
    await telemetry.reset();
    await telemetry.log(LogLevel.warning, 'Bearer hidden');
    await telemetry.capture(
      StateError('hidden'),
      StackTrace.current,
      context: {'password': 'hidden'},
    );
    expect(output.last['type'], 'StateError');
    expect(output.toString(), isNot(contains('hidden')));
    expect(output.last.containsKey('userId'), isFalse);
  });

  test(
    'feature flags use typed defaults and discard stale refreshes',
    () async {
      final pending = [Completer<Properties>(), Completer<Properties>()];
      var index = 0;
      final flags = RemoteFeatureFlags(
        load: () => pending[index++].future,
        defaults: {'limit': 10},
      );
      final first = flags.refresh();
      final second = flags.refresh();
      pending.last.complete({'show': true, 'limit': 'bad'});
      await second;
      pending.first.complete({'show': false});
      await first;
      expect(flags.get('limit', 0), 10);
      expect(flags.get('show', false), isTrue);
      flags.dispose();
    },
  );

  test('notification center recovers from fetch failure, merges pages and realtime, acknowledges reads', () async {
    final events = StreamController<AppNotification>.broadcast(sync: true);
    AppNotification item(String id) => AppNotification(
      id: id,
      type: 'mention',
      title: id,
      body: id,
      createdAt: DateTime.utc(2026, 1, int.parse(id)),
    );
    var failed = false;
    final acknowledged = <String?>[];
    final center = const InboxProvider().create(
      fetch: (cursor) async {
        if (!failed) {
          failed = true;
          throw StateError('offline');
        }
        return cursor == null
            ? (items: [item('2')], nextCursor: 'older', unread: 2)
            : (items: [item('1')], nextCursor: null, unread: 2);
      },
      markRead: (id) async {
        acknowledged.add(id);
      },
      events: events.stream,
    );
    await center.refresh();
    expect(center.lastError, isA<StateError>());
    await center.refresh();
    expect(center.lastError, isNull);
    expect(center.hasMore, isTrue);
    await center.loadMore();
    expect(center.hasMore, isFalse);
    events
      ..add(item('3'))
      ..add(item('3'));
    expect(center.unreadCount, 3);
    expect(center.notifications.map((item) => item.id), ['3', '2', '1']);
    await center.markAsRead('2');
    expect(center.unreadCount, 2);
    await center.markAllAsRead();
    expect(center.unreadCount, 0);
    expect(center.notifications.every((item) => item.read), isTrue);
    expect(acknowledged, ['2', null]);
    center.dispose();
    await events.close();
  });
}
