import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

import 'realtime.dart';

const notificationCenterBond = Bond<NotificationCenterProvider>(
  'notification-center',
);

class AppNotification {
  const AppNotification({
    required this.id,
    required this.type,
    required this.title,
    required this.body,
    required this.createdAt,
    this.read = false,
    this.actionUrl,
    this.avatar,
    this.metadata = const {},
  });
  final String id, type, title, body;
  final DateTime createdAt;
  final bool read;
  final Uri? actionUrl, avatar;
  final Map<String, Object?> metadata;
  static AppNotification? tryParse(Object? data) {
    if (data is! Map || data['id'] is! String || data['title'] is! String)
      return null;
    String text(String key) => data[key] is String ? data[key] as String : '';
    Uri? url(String key) => text(key).isEmpty ? null : Uri.tryParse(text(key));
    final metadata = data['metadata'];
    return AppNotification(
      id: text('id'),
      title: text('title'),
      type: text('type'),
      body: text('body'),
      createdAt: DateTime.tryParse(text('createdAt')) ?? DateTime.now(),
      read: data['read'] == true,
      actionUrl: url('actionUrl'),
      avatar: url('avatar'),
      metadata: metadata is Map<String, Object?>
          ? Map.unmodifiable(metadata)
          : const {},
    );
  }

  AppNotification markRead() => AppNotification(
    id: id,
    type: type,
    title: title,
    body: body,
    createdAt: createdAt,
    read: true,
    actionUrl: actionUrl,
    avatar: avatar,
    metadata: metadata,
  );
}

typedef NotificationPage = ({
  List<AppNotification> items,
  String? nextCursor,
  int unread,
});

typedef NotificationState = ({
  List<AppNotification> notifications,
  int unreadCount,
  bool loading,
  bool hasMore,
  Object? lastError,
});
typedef NotificationFetch =
    Future<({List<AppNotification> items, String? nextCursor})> Function(
      String? cursor,
      int limit,
    );

Stream<AppNotification> notificationEvents(
  Stream<RealtimeEvent> events, {
  String eventName = 'notification',
}) => events
    .where((event) => event.event == eventName)
    .map((event) => AppNotification.tryParse(event.data))
    .where((item) => item != null)
    .cast<AppNotification>();

abstract interface class NotificationCenterProvider {
  NotificationCenter createNotificationCenter({
    required NotificationFetch fetchNotifications,
    required Future<int> Function() fetchUnreadCount,
    required Future<void> Function(String id) markAsRead,
    required Future<void> Function() markAllAsRead,
    ValueChanged<AppNotification>? onNotification,
    Stream<AppNotification>? events,
    Duration? pollInterval,
  });
  NotificationCenter create({
    required Future<NotificationPage> Function(String? cursor) fetch,
    required Future<void> Function(String? id) markRead,
    Stream<AppNotification>? events,
    Duration? pollInterval,
  });
}

class InboxProvider implements NotificationCenterProvider {
  const InboxProvider({this.pageSize = 20, this.refreshUnreadOnPoll = true})
    : assert(pageSize > 0);
  final int pageSize;
  final bool refreshUnreadOnPoll;

  @override
  NotificationCenter createNotificationCenter({
    required NotificationFetch fetchNotifications,
    required Future<int> Function() fetchUnreadCount,
    required Future<void> Function(String id) markAsRead,
    required Future<void> Function() markAllAsRead,
    ValueChanged<AppNotification>? onNotification,
    Stream<AppNotification>? events,
    Duration? pollInterval,
  }) => NotificationCenter(
    (cursor, refresh, poll) async {
      final result = await fetchNotifications(cursor, pageSize);
      final readCount = refresh && (!poll || refreshUnreadOnPoll);
      return (
        items: result.items,
        nextCursor: result.nextCursor,
        unread: readCount ? await fetchUnreadCount() : null,
      );
    },
    (id) => id == null ? markAllAsRead() : markAsRead(id),
    events,
    pollInterval,
    onNotification,
  );

  @override
  NotificationCenter create({
    required Future<NotificationPage> Function(String? cursor) fetch,
    required Future<void> Function(String? id) markRead,
    Stream<AppNotification>? events,
    Duration? pollInterval,
  }) => NotificationCenter(
    (cursor, _, _) => fetch(cursor),
    markRead,
    events,
    pollInterval,
    null,
  );
}

/// Fetch returns the authoritative unread count for the inbox across all
/// pages. A null markRead ID acknowledges the entire inbox.
class NotificationCenter extends ChangeNotifier {
  NotificationCenter(
    this._fetch,
    this._markRead,
    Stream<AppNotification>? events,
    Duration? interval,
    this._notify,
  ) {
    _subscription = events?.listen(
      _receive,
      onError: (Object error) {
        _error = error;
        notifyListeners();
      },
    );
    if (interval != null && interval > Duration.zero) {
      _timer = Timer.periodic(interval, (_) {
        if (!_loading) _load(refresh: true, keepPages: true);
      });
    }
  }
  final Future<({List<AppNotification> items, String? nextCursor, int? unread})>
  Function(String?, bool, bool)
  _fetch;
  final ValueChanged<AppNotification>? _notify;
  NotificationState getState() => (
    notifications: notifications,
    unreadCount: unreadCount,
    loading: loading,
    hasMore: hasMore,
    lastError: lastError,
  );
  VoidCallback onUpdate(ValueChanged<NotificationState> handler) {
    void notify() => handler(getState());
    addListener(notify);
    return () => removeListener(notify);
  }

  final Future<void> Function(String?) _markRead;
  final _items = <String, AppNotification>{};
  final _incoming = <String, AppNotification>{};
  final _readDuringFetch = <String>{};
  StreamSubscription<AppNotification>? _subscription;
  Timer? _timer;
  bool _disposed = false, _loading = false, _initial = true;
  int _unread = 0;
  Object? _error;
  String? _cursor;

  List<AppNotification> get notifications => List.unmodifiable(
    _items.values.toList()..sort((a, b) => b.createdAt.compareTo(a.createdAt)),
  );
  int get unreadCount => _unread;
  bool get loading => _loading;
  bool get hasMore => _initial || _cursor != null;
  Object? get lastError => _error;

  void _receive(AppNotification item) {
    if (_disposed || _items.containsKey(item.id)) return;
    if (_loading) _incoming[item.id] = item;

    if (!item.read) _unread++;
    _items[item.id] = item;
    _notify?.call(item);
    if (!_disposed) notifyListeners();
  }

  Future<void> refresh() => _load(refresh: true);
  Future<void> loadMore() => _load(refresh: false);
  Future<void> _load({required bool refresh, bool keepPages = false}) async {
    if (_disposed || _loading || (!refresh && !hasMore)) return;
    _loading = true;
    notifyListeners();
    try {
      final page = await _fetch(refresh ? null : _cursor, refresh, keepPages);
      if (_disposed) return;
      if (refresh && !keepPages) _items.clear();
      if (!keepPages || _initial) _cursor = page.nextCursor;
      _initial = false;
      _unread = page.unread ?? _unread;
      for (final item in page.items) {
        if (_items.containsKey(item.id)) continue;
        _items[item.id] = item;
        if (keepPages) _notify?.call(item);
        if (_disposed) return;
      }
      for (final item in _incoming.values) {
        if (page.unread != null &&
            !item.read &&
            !page.items.any((other) => other.id == item.id))
          _unread++;
        _items[item.id] = item;
      }
      for (final id in _readDuringFetch) {
        _acknowledge(id);
      }
      _error = null;
    } catch (error) {
      if (!_disposed) _error = error;
    } finally {
      _incoming.clear();
      _readDuringFetch.clear();
      _loading = false;
      if (!_disposed) notifyListeners();
    }
  }

  void _acknowledge(String id) {
    final item = _items[id];
    if (item != null && !item.read) {
      _items[id] = item.markRead();
      if (_unread > 0) _unread--;
    }
  }

  Future<void> markAsRead(String id) async {
    if (_disposed) return;
    await _markRead(id);
    if (_disposed) return;
    if (_loading) _readDuringFetch.add(id);
    _acknowledge(id);
    notifyListeners();
  }

  Future<void> markAllAsRead() async {
    if (_disposed) return;
    final before = _items.keys.toSet();
    await _markRead(null);
    if (_disposed) return;
    if (_loading) _readDuringFetch.addAll(before);
    for (final id in before) {
      _acknowledge(id);
    }
    _unread = _items.values.where((item) => !item.read).length;
    notifyListeners();
  }

  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _items.clear();
    _incoming.clear();
    _readDuringFetch.clear();
    _unread = 0;
    _initial = false;
    _loading = false;
    _cursor = null;
    _error = null;
    _timer?.cancel();
    _subscription?.cancel();
    super.dispose();
  }
}
