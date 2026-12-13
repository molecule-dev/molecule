import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/molecule_providers.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
http.Response page(String title, {bool read = false, int total = 1}) =>
    http.Response(
      jsonEncode({
        'total': total,
        'items': [
          if (total > 0)
            {
              'id': 'id',
              'type': 'message',
              'read': read,
              'title': title,
              'body': 'Body',
              'createdAt': '2026-01-01',
              'data': {'href': '/inbox'},
            },
        ],
      }),
      200,
      headers: {'content-type': 'application/json'},
    );
void main() {
  testWidgets(
    'notification panel exposes unread state, retry, actions and empty content',
    (tester) async {
      final events = <String>[];
      await tester.pumpWidget(
        host(
          NotificationCenterPanel(
            items: [
              NotificationItem(
                id: 'one',
                title: const Text('New'),
                body: const Text('Detail'),
                onTap: () => events.add('open'),
              ),
              const NotificationItem(id: 'two', read: true, title: Text('Old')),
            ],
            lastError: StateError('private'),
            onRetry: () => events.add('retry'),
            onViewAll: () => events.add('view'),
            onMarkAllRead: () => events.add('mark'),
          ),
        ),
      );
      expect(find.bySemanticsLabel(RegExp('Unread')), findsOneWidget);
      expect(find.text('Could not load notifications.'), findsOneWidget);
      expect(find.text('Detail'), findsOneWidget);
      for (final label in ['Retry', 'New', 'Mark all as read', 'View all']) {
        await tester.tap(find.text(label));
      }
      expect(events, ['retry', 'open', 'mark', 'view']);
      await tester.pumpWidget(
        host(
          const NotificationCenterPanel(items: [], emptyState: Text('Empty')),
        ),
      );
      expect(find.text('Empty'), findsOneWidget);
      expect(find.text('View all'), findsNothing);
    },
  );
  testWidgets(
    'notification feed formats relative times and activates only linked rows',
    (tester) async {
      final now = DateTime.utc(2026, 1, 6);
      String ago(int m) => fmtRelativeShort(
        now.subtract(Duration(minutes: m)).toIso8601String(),
        now: now,
      );
      expect([-1, 12, 60, 1439, 1440, 7200].map(ago), [
        '0m',
        '12m',
        '1h',
        '23h',
        '1d',
        '5d',
      ]);
      expect(fmtRelativeShort('invalid'), isEmpty);
      final routes = <String>[];
      await tester.pumpWidget(
        host(
          NotificationFeed(const [
            FeedItem(
              id: 'a',
              title: 'Open',
              icon: Icons.chat,
              createdAt: '2026-01-01',
              body: 'Message',
              href: '/thread',
              unread: true,
            ),
            FeedItem(
              id: 'b',
              title: 'Static',
              icon: Icons.mail,
              createdAt: 'invalid',
              body: 'Details',
            ),
          ], onNavigate: routes.add),
        ),
      );
      expect(find.byIcon(Icons.chat), findsOneWidget);
      expect(find.byIcon(Icons.circle), findsOneWidget);
      await tester.tap(find.text('Open'));
      await tester.tap(find.text('Static'));
      expect(routes, ['/thread']);
    },
  );
  testWidgets(
    'notifications page drops superseded responses, paginates, resets filters and reloads writes',
    (tester) async {
      final requests = <Uri>[], actions = <String>[];
      final latePage = Completer<http.Response>();
      var marked = false;
      final client = HttpClient(
        baseUrl: Uri.parse('https://example.test/'),
        transport: MockClient((request) async {
          requests.add(request.url);
          if (request.method == 'POST') {
            expect(request.url.path, '/api/notifications/read-all');
            marked = true;
            return http.Response('{}', 200);
          }
          expect(request.url.path, '/api/notifications');
          final query = request.url.queryParameters;
          if (query['read'] == 'false') return latePage.future;
          return page(
            query['type'] == 'mention' ? 'Mention' : 'Notice',
            total: 3,
            read: marked,
          );
        }),
      );
      await tester.pumpWidget(
        host(
          NotificationsPage(
            http: client,
            pageSize: 2,
            typeIcons: const {'message': Icons.sms},
            onNavigate: actions.add,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(requests.single.queryParameters, {'offset': '0', 'limit': '2'});
      expect(find.text('Page 1 of 2'), findsOneWidget);
      expect(find.byIcon(Icons.sms), findsOneWidget);
      await tester.tap(find.text('Notice'));
      expect(actions, ['/inbox']);
      await tester.tap(find.text('Next'));
      await tester.pumpAndSettle();
      expect(requests.last.queryParameters['offset'], '2');
      expect(find.text('Page 2 of 2'), findsOneWidget);
      await tester.tap(find.text('Unread'));
      await tester.pump();
      expect(requests.last.queryParameters, {
        'offset': '0',
        'limit': '2',
        'read': 'false',
      });
      await tester.tap(find.text('Mentions'));
      await tester.pumpAndSettle();
      expect(requests.last.queryParameters['type'], 'mention');
      latePage.complete(page('Stale'));
      await tester.pumpAndSettle();
      expect(find.text('Mention'), findsOneWidget);
      expect(find.text('Stale'), findsNothing);
      await tester.tap(find.text('Mark 1 as read'));
      await tester.pumpAndSettle();
      expect(marked, isTrue);
      expect(requests.last.queryParameters['type'], 'mention');
      expect(find.text('Mark 1 as read'), findsNothing);
    },
  );
  testWidgets(
    'notifications page recovers from malformed payloads and empty responses',
    (tester) async {
      var loads = 0;
      final client = HttpClient(
        baseUrl: Uri.parse('https://example.test/'),
        transport: MockClient((request) async {
          expect(request.url.path, '/alerts');
          if (loads++ == 0) return http.Response('{}', 200);
          return page('', total: 0);
        }),
      );
      await tester.pumpWidget(
        host(NotificationsPage(http: client, endpoint: '/alerts')),
      );
      await tester.pumpAndSettle();
      expect(find.text('Could not load notifications.'), findsOneWidget);
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(find.text('You’re all caught up'), findsOneWidget);
      expect(loads, 2);
    },
  );
}
