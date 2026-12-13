import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

class NotificationItem {
  const NotificationItem({
    required this.id,
    required this.title,
    this.body,
    this.timestamp,
    this.leading,
    this.read = false,
    this.onTap,
  });
  final String id;
  final Widget title;
  final Widget? body, timestamp, leading;
  final bool read;
  final VoidCallback? onTap;
}

class _Notice extends StatelessWidget {
  const _Notice(this.item);
  final NotificationItem item;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context), tokens = MoleculeTheme.of(context);
    return ListTile(
      key: ValueKey(item.id),
      onTap: item.onTap,
      leading: item.leading,
      title: item.title,
      subtitle: item.body,
      tileColor: item.read ? null : theme.colorScheme.primaryContainer,
      trailing: Row(
        mainAxisSize: MainAxisSize.min,
        spacing: tokens.smallGap,
        children: [
          ?item.timestamp,
          if (!item.read)
            Icon(
              Icons.circle,
              size: tokens.gap,
              color: theme.colorScheme.primary,
              semanticLabel: t('notifications.unread', defaultValue: 'Unread'),
            ),
        ],
      ),
    );
  }
}

class NotificationCenterPanel extends StatelessWidget {
  const NotificationCenterPanel({
    super.key,
    required this.items,
    this.title,
    this.onMarkAllRead,
    this.onViewAll,
    this.emptyState,
    this.lastError,
    this.onRetry,
  });
  final List<NotificationItem> items;
  final Widget? title, emptyState;
  final VoidCallback? onMarkAllRead, onViewAll, onRetry;
  final Object? lastError;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: theme.smallGap,
      children: [
        Row(
          children: [
            Expanded(
              child: Semantics(
                header: true,
                child:
                    title ??
                    Text(
                      t('notifications.title', defaultValue: 'Notifications'),
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
              ),
            ),
            if (items.isNotEmpty && onMarkAllRead != null)
              TextButton(
                onPressed: onMarkAllRead,
                child: Text(
                  t(
                    'notifications.markAllRead',
                    defaultValue: 'Mark all as read',
                  ),
                ),
              ),
          ],
        ),
        if (lastError != null)
          Semantics(
            liveRegion: true,
            child: Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(
                  t(
                    'notifications.loadError',
                    defaultValue: 'Could not load notifications.',
                  ),
                ),
                TextButton(
                  onPressed: onRetry,
                  child: Text(t('notifications.retry', defaultValue: 'Retry')),
                ),
              ],
            ),
          ),
        if (items.isEmpty)
          emptyState ??
              Text(t('notifications.empty', defaultValue: 'No notifications'))
        else
          Flexible(
            child: ListView.builder(
              shrinkWrap: true,
              itemCount: items.length,
              itemBuilder: (_, index) => _Notice(items[index]),
            ),
          ),
        if (items.isNotEmpty && onViewAll != null)
          TextButton(
            onPressed: onViewAll,
            child: Text(t('notifications.viewAll', defaultValue: 'View all')),
          ),
      ],
    );
  }
}

String fmtRelativeShort(String iso, {DateTime? now}) {
  final when = DateTime.tryParse(iso);
  if (when == null) return '';
  final elapsed = (now ?? DateTime.now()).difference(when);
  if (elapsed.isNegative) return '0m';
  if (elapsed.inMinutes < 60) return '${elapsed.inMinutes}m';
  if (elapsed.inHours < 24) return '${elapsed.inHours}h';
  return '${elapsed.inDays}d';
}

const notificationTypeIcons = <String, IconData>{
  'system': Icons.campaign,
  'message': Icons.chat,
  'mention': Icons.alternate_email,
  'alert': Icons.priority_high,
  'reminder': Icons.schedule,
  'comment': Icons.mode_comment,
  'follow': Icons.person_add,
  'like': Icons.favorite,
  'invite': Icons.mail,
  'payment': Icons.payments,
  'shipment': Icons.local_shipping,
  'status': Icons.info,
};

class FeedItem {
  const FeedItem({
    required this.id,
    required this.icon,
    required this.title,
    required this.body,
    required this.createdAt,
    this.href,
    this.unread = false,
  });
  final String id, title, body, createdAt;
  final IconData icon;
  final String? href;
  final bool unread;
  factory FeedItem.fromJson(Map data, Map<String, IconData> overrides) {
    final type = data['type'], meta = data['data'];
    final link = meta is Map ? meta['href'] : null;
    return FeedItem(
      id: data['id'] as String,
      title: data['title'] as String,
      body: data['body'] as String,
      createdAt: data['createdAt'] as String,
      unread: data['read'] != true,
      href: link is String && link.isNotEmpty ? link : null,
      icon:
          overrides[type] ?? notificationTypeIcons[type] ?? Icons.notifications,
    );
  }
}

class NotificationFeed extends StatelessWidget {
  const NotificationFeed(
    this.items, {
    super.key,
    this.ariaLabel,
    this.onNavigate,
  });
  final List<FeedItem> items;
  final String? ariaLabel;
  final ValueChanged<String>? onNavigate;
  @override
  Widget build(BuildContext context) => Semantics(
    container: true,
    label: ariaLabel,
    explicitChildNodes: true,
    child: ListView.builder(
      shrinkWrap: true,
      itemCount: items.length,
      itemBuilder: (context, index) {
        final item = items[index], link = item.href;
        return Semantics(
          link: link != null && link.isNotEmpty,
          child: _Notice(
            NotificationItem(
              id: item.id,
              title: Text(item.title),
              body: Text(item.body),
              read: !item.unread,
              leading: Icon(item.icon),
              timestamp: Text(fmtRelativeShort(item.createdAt)),
              onTap: link == null || link.isEmpty
                  ? null
                  : () {
                      if (onNavigate != null) {
                        onNavigate!(link);
                      } else {
                        Navigator.of(context).pushNamed(link);
                      }
                    },
            ),
          ),
        );
      },
    ),
  );
}

enum NotificationsFilter {
  all,
  unread,
  mentions;

  String get label => switch (this) {
    all => t('notificationsPage.filterAll', defaultValue: 'All'),
    unread => t('notificationsPage.filterUnread', defaultValue: 'Unread'),
    mentions => t('notificationsPage.filterMentions', defaultValue: 'Mentions'),
  };
}

class NotificationsPage extends StatefulWidget {
  const NotificationsPage({
    super.key,
    required this.http,
    this.pageSize = 20,
    this.endpoint = '/api/notifications',
    this.markAllReadEndpoint = '/api/notifications/read-all',
    this.typeIcons = const {},
    this.onNavigate,
  }) : assert(pageSize > 0);
  final HttpProvider http;
  final int pageSize;
  final String endpoint, markAllReadEndpoint;
  final Map<String, IconData> typeIcons;
  final ValueChanged<String>? onNavigate;
  @override
  State<NotificationsPage> createState() => _NotificationsPageState();
}

class _NotificationsPageState extends State<NotificationsPage> {
  int _request = 0, _offset = 0, _total = 0;
  NotificationsFilter _filter = NotificationsFilter.all;
  bool _loading = true, _failed = false, _marking = false;
  List<FeedItem> _items = [];
  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(NotificationsPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.http != widget.http ||
        oldWidget.pageSize != widget.pageSize ||
        oldWidget.endpoint != widget.endpoint ||
        oldWidget.typeIcons != widget.typeIcons) {
      _offset = 0;
      _load();
    }
  }

  Future<void> _load() async {
    final request = ++_request;
    setState(() {
      _loading = true;
      _failed = false;
    });
    try {
      final result = await widget.http.get(
        widget.endpoint,
        params: {
          'limit': widget.pageSize,
          'offset': _offset,
          if (_filter == NotificationsFilter.unread) 'read': false,
          if (_filter == NotificationsFilter.mentions) 'type': 'mention',
        },
      );
      if (!mounted || request != _request) return;
      final page = result.data as Map;
      final items = [
        for (final entry in page['items'] as List)
          FeedItem.fromJson(entry as Map, widget.typeIcons),
      ];
      final total = page['total'] as int;
      setState(() {
        _items = items;
        _total = total;
        _loading = false;
      });
    } catch (_) {
      if (mounted && request == _request)
        setState(() {
          _loading = false;
          _failed = true;
          _total = 0;
          _items = [];
        });
    }
  }

  Future<void> _markAll() async {
    setState(() => _marking = true);
    final http = widget.http;
    final endpoint = widget.markAllReadEndpoint;
    try {
      await http.post(endpoint, null);
    } catch (_) {
      // Reconcile best-effort writes with the authoritative list.
    }
    if (!mounted) return;
    setState(() => _marking = false);
    if (http == widget.http && endpoint == widget.markAllReadEndpoint)
      await _load();
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        unread = _items.where((i) => i.unread).length,
        limit = widget.pageSize;
    final title = t('notificationsPage.title', defaultValue: 'Notifications');
    return Column(
      spacing: theme.smallGap,
      children: [
        Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          spacing: theme.gap,
          children: [
            Semantics(
              header: true,
              child: Text(title, style: Theme.of(context).textTheme.titleLarge),
            ),
            if (unread > 0)
              TextButton(
                onPressed: _marking || _loading ? null : _markAll,
                child: Text(
                  t(
                    'notificationsPage.markAllRead',
                    values: {'count': unread},
                    defaultValue: 'Mark {{count}} as read',
                  ),
                ),
              ),
          ],
        ),
        Semantics(
          container: true,
          label: t(
            'notificationsPage.filterAriaLabel',
            defaultValue: 'Filter notifications',
          ),
          child: Wrap(
            spacing: theme.smallGap,
            children: [
              for (final value in NotificationsFilter.values)
                ChoiceChip(
                  label: Text(value.label),
                  selected: value == _filter,
                  onSelected: (_) {
                    if (value == _filter && _offset == 0) return;
                    _filter = value;
                    _offset = 0;
                    _load();
                  },
                ),
            ],
          ),
        ),
        if (_loading)
          LinearProgressIndicator(
            semanticsLabel: t(
              'notificationsPage.loading',
              defaultValue: 'Loading notifications…',
            ),
          ),
        Expanded(
          child: _failed
              ? Center(
                  child: Semantics(
                    liveRegion: true,
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          t(
                            'notificationsPage.error',
                            defaultValue: 'Could not load notifications.',
                          ),
                        ),
                        TextButton(
                          onPressed: _load,
                          child: Text(
                            t('notifications.retry', defaultValue: 'Retry'),
                          ),
                        ),
                      ],
                    ),
                  ),
                )
              : _items.isEmpty && !_loading
              ? Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        t(
                          'notificationsPage.emptyTitle',
                          defaultValue: 'You’re all caught up',
                        ),
                      ),
                      Text(
                        t(
                          'notificationsPage.emptyBody',
                          defaultValue: 'New notifications will appear here.',
                        ),
                      ),
                    ],
                  ),
                )
              : NotificationFeed(
                  _items,
                  ariaLabel: t(
                    'notificationsPage.feedAriaLabel',
                    defaultValue: 'Notifications',
                  ),
                  onNavigate: widget.onNavigate,
                ),
        ),
        if (_total > limit || _offset > 0)
          Semantics(
            container: true,
            label: t(
              'notificationsPage.paginationAriaLabel',
              defaultValue: 'Pagination',
            ),
            child: Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                TextButton(
                  onPressed: _offset > 0 && !_loading
                      ? () {
                          _offset -= limit;
                          _load();
                        }
                      : null,
                  child: Text(
                    t('notificationsPage.prev', defaultValue: 'Previous'),
                  ),
                ),
                Text(
                  t(
                    'notificationsPage.pageOf',
                    values: {
                      'current': _offset ~/ limit + 1,
                      'total': (_total / limit).ceil(),
                    },
                    defaultValue: 'Page {{current}} of {{total}}',
                  ),
                ),
                TextButton(
                  onPressed: _offset + limit < _total && !_loading
                      ? () {
                          _offset += limit;
                          _load();
                        }
                      : null,
                  child: Text(
                    t('notificationsPage.next', defaultValue: 'Next'),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
