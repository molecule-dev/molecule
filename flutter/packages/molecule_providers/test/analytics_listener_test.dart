import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Location extends RouteInformationProvider with ChangeNotifier {
  @override
  RouteInformation value = RouteInformation(uri: Uri.parse('/home'));
  void go(String path) {
    value = RouteInformation(uri: Uri.parse(path));
    notifyListeners();
  }
}

void main() {
  testWidgets(
    'route listener tracks mount, search and path once and detaches old sources',
    (tester) async {
      final first = _Location(), second = _Location();
      final events = <Properties>[];
      setProvider(
        analyticsBond,
        Telemetry(sink: events.add, analyticsEnabled: true),
      );
      addTearDown(() => unbond(analyticsBond));
      Widget listener(_Location source) => AnalyticsRouteListener(
        source: source,
        origin: Uri.parse('https://example.org'),
      );
      await tester.pumpWidget(listener(first));
      expect(events.single['name'], '/home');
      expect(events.single['url'], 'https://example.org/home');
      first.go('/home#heading');
      first.go('/home?code=private');
      first.go('/home?code=private#again');
      expect(events.map((e) => e['path']), ['/home', '/home']);
      expect(events.toString(), isNot(contains('private')));
      await tester.pumpWidget(listener(second));
      first.go('/old');
      final next = <Properties>[];
      setProvider(
        analyticsBond,
        Telemetry(sink: next.add, analyticsEnabled: true),
      );
      second.go('/settings');
      await tester.pumpWidget(const SizedBox());
      second.go('/removed');
      expect(next.single['path'], '/settings');
      expect(events, hasLength(3));
    },
  );
  testWidgets(
    'route listener observes a live GoRouter and handles failed page delivery',
    (tester) async {
      final failures = <Object>[];
      final router = GoRouter(
        routes: [
          for (final path in ['/', '/next'])
            GoRoute(
              path: path,
              builder: (_, _) =>
                  AnalyticsRouteListener(onError: (e, _) => failures.add(e)),
            ),
        ],
      );
      addTearDown(router.dispose);
      setProvider(
        analyticsBond,
        Telemetry(
          sink: (_) => throw StateError('offline'),
          analyticsEnabled: true,
        ),
      );
      addTearDown(() => unbond(analyticsBond));
      await tester.pumpWidget(
        WidgetsApp.router(color: const Color(0), routerConfig: router),
      );
      await tester.pumpAndSettle();
      expect(failures.single, isStateError);
      router.go('/?filter=recent');
      await tester.pumpAndSettle();
      expect(failures, hasLength(2));
    },
  );
}
