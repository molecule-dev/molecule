import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

AppNotification _item(String id) => AppNotification(
  id: id,
  type: 'mention',
  title: id,
  body: id,
  createdAt: DateTime.utc(2026, 1, int.parse(id)),
);

void main() {
  testWidgets(
    'notification polling skips overlapping ticks, surfaces failures and cancels subscriptions',
    (tester) async {
      setProvider(
        notificationCenterBond,
        const InboxProvider(pageSize: 4, refreshUnreadOnPoll: false),
      );
      addTearDown(() => unbond(notificationCenterBond));
      final pending =
          Completer<({List<AppNotification> items, String? nextCursor})>();
      var calls = 0, unreadCalls = 0, marks = 0;
      final limits = <int>[];
      final incoming = <String>[];
      final states = <NotificationState>[];
      final center = getProvider(notificationCenterBond)
          .createNotificationCenter(
            fetchNotifications: (cursor, limit) async {
              limits.add(limit);
              calls++;
              if (calls == 1) return pending.future;
              if (calls == 2) throw StateError('offline');
              return (items: [_item('3'), _item('2')], nextCursor: null);
            },
            fetchUnreadCount: () async => ++unreadCalls,
            markAsRead: (id) async {
              marks++;
            },
            markAllAsRead: () async {
              marks++;
            },
            onNotification: (item) => incoming.add(item.id),
            pollInterval: const Duration(seconds: 1),
          );
      final stop = center.onUpdate(states.add);
      expect(center.hasMore, isTrue);
      await tester.pump(const Duration(seconds: 4));
      expect(limits, [4]);
      expect(calls, 1);
      expect(states.single.loading, isTrue);
      pending.complete((items: [_item('2')], nextCursor: 'older'));
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      expect(center.lastError, isA<StateError>());
      expect(center.notifications.single.id, '2');
      await tester.pump(const Duration(seconds: 1));
      expect(center.lastError, isNull);
      expect(incoming, ['2', '3']);
      expect(unreadCalls, 0);
      final size = states.length;
      stop();
      await center.refresh();
      expect(states.length, size);
      expect(unreadCalls, 1);
      expect(center.unreadCount, 1);
      await center.markAsRead('2');
      await center.markAllAsRead();
      expect(center.unreadCount, 0);
      center.dispose();
      center.dispose();
      expect(center.notifications, isEmpty);
      expect(center.hasMore, isFalse);
      await tester.pump(const Duration(seconds: 3));
      await center.refresh();
      await center.markAsRead('2');
      await center.markAllAsRead();
      expect(limits, [4, 4, 4, 4]);
      expect(calls, 4);
      expect(marks, 2);
    },
  );

  test('notification realtime parses custom events once, preserves stale inbox, and paginates by cursor', () async {
    final events = StreamController<RealtimeEvent>.broadcast(sync: true);
    final incoming = <String>[];
    final cursors = <String?>[];
    var failed = false;
    final center = const InboxProvider().createNotificationCenter(
      fetchNotifications: (cursor, limit) async {
        cursors.add(cursor);
        if (failed) throw StateError('offline');
        return cursor == null
            ? (items: [_item('2')], nextCursor: 'older')
            : (items: [_item('2'), _item('1')], nextCursor: null);
      },
      fetchUnreadCount: () async => 2,
      markAsRead: (id) async {},
      markAllAsRead: () async {},
      onNotification: (item) => incoming.add(item.id),
      events: notificationEvents(events.stream, eventName: 'alert'),
    );
    await center.refresh();
    await center.loadMore();
    await center.loadMore();
    expect(cursors, [null, 'older']);
    failed = true;
    await center.refresh();
    expect(center.lastError, isA<StateError>());
    expect(center.notifications.map((item) => item.id), ['2', '1']);
    events.add((event: 'other', data: {'id': '4', 'title': 'skip'}));
    events.add((event: 'alert', data: {'id': 3, 'title': 'bad'}));
    for (var i = 0; i < 2; i++) {
      events.add((
        event: 'alert',
        data: {
          'id': '3',
          'title': 'ok',
          'createdAt': '2026-01-03T00:00:00Z',
          'metadata': {'value': 1},
        },
      ));
    }
    expect(incoming, ['3']);
    expect(center.notifications.first.metadata, {'value': 1});
    expect(center.unreadCount, 3);
    expect(
      () => center.getState().notifications.clear(),
      throwsUnsupportedError,
    );
    center.dispose();
    expect(events.hasListener, isFalse);
    await events.close();
  });
}
