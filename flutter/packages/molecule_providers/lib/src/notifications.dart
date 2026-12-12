import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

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

abstract interface class NotificationCenterProvider {
  NotificationCenter create({
    required Future<NotificationPage> Function(String? cursor) fetch,
    required Future<void> Function(String? id) markRead,
    Stream<AppNotification>? events,
    Duration? pollInterval,
  });
}

class InboxProvider implements NotificationCenterProvider {
  const InboxProvider();

  @override
  NotificationCenter create({
    required Future<NotificationPage> Function(String? cursor) fetch,
    required Future<void> Function(String? id) markRead,
    Stream<AppNotification>? events,
    Duration? pollInterval,
  }) => NotificationCenter._(fetch, markRead, events, pollInterval);
}

/// Fetch returns the authoritative unread count for the inbox across all
/// pages. A null markRead ID acknowledges the entire inbox.
class NotificationCenter extends ChangeNotifier {
  NotificationCenter._(
    this._fetch,
    this._markRead,
    Stream<AppNotification>? events,
    Duration? interval,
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
  final Future<NotificationPage> Function(String?) _fetch;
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
    final prior = _items[item.id];
    if (_loading) _incoming[item.id] = item;
    if (prior != null && !prior.read) _unread--;
    if (!item.read) _unread++;
    _items[item.id] = item;
    notifyListeners();
  }

  Future<void> refresh() => _load(refresh: true);
  Future<void> loadMore() => _load(refresh: false);
  Future<void> _load({required bool refresh, bool keepPages = false}) async {
    if (_disposed || _loading || (!refresh && !hasMore)) return;
    _loading = true;
    notifyListeners();
    try {
      final page = await _fetch(refresh ? null : _cursor);
      if (_disposed) return;
      if (refresh && !keepPages) _items.clear();
      if (!keepPages || _initial) _cursor = page.nextCursor;
      _initial = false;
      _unread = page.unread;
      for (final item in page.items) {
        _items[item.id] = item;
      }
      for (final item in _incoming.values) {
        if (!item.read && !page.items.any((other) => other.id == item.id))
          _unread++;
        _items[item.id] = item;
      }
      for (final id in _readDuringFetch) {
        _acknowledge(id);
      }
      _error = null;
    } catch (error) {
      _error = error;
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
    if (_items[id]?.read != false) return;
    await _markRead(id);
    if (_disposed) return;
    if (_loading) _readDuringFetch.add(id);
    _acknowledge(id);
    notifyListeners();
  }

  Future<void> markAllAsRead() async {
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
    _disposed = true;
    _timer?.cancel();
    _subscription?.cancel();
    super.dispose();
  }
}
