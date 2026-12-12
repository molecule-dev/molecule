import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Tokens implements TokenStore {
  String? value;
  Future<String?> read() async => value;
  Future<void> write(String? token) async {
    value = token;
  }
}

void main() {
  tearDown(reset);
  test('Default bonds install shared services once and preserve selected providers', () {
    final storage = MemoryStorage();
    bond(storageBond, storage);
    bond(themeBond, const GlassThemeProvider());
    setupAllDefaultBonds();
    setupAllDefaultBonds();
    expect(getProvider(storageBond), same(storage));
    expect(getProvider(themeBond), isA<GlassThemeProvider>());
    expect(getProvider(stateBond), same(simpleProvider));
    expect(getProvider(routingBond), isA<GoRouterProvider>());
    expect(getProvider(iconSetBond), same(moleculeIcons));
    expect(getFont(FontRole.sans)?.family, 'Arimo');
    expect(getProvider(formsBond), isA<ReactiveFormsProvider>());
    expect(getProvider(i18nBond), same(translations));
  });
  test('Default session shares rotated credentials with HTTP and keeps later replacements on disposal', () async {
    final headers = <String?>[];
    final transport = MockClient((request) async {
      headers.add(request.headers['authorization']);
      return http.Response('{}', 200);
    });
    final session = DefaultSession(
      apiBase: Uri.parse('https://example.org/api/'),
      authTransport: transport,
      transport: transport,
      tokenStore: _Tokens(),
    );
    addTearDown(session.dispose);
    session.install();
    expect(session.install, throwsStateError);
    final auth = getProvider(authBond);
    Future<void> read() async {
      await getProvider(httpBond)
          .request(const RequestConfig(HttpMethod.get, 'sample'));
    }

    await auth.setSession(
      AuthSession(User.fromJson({'id': '1'}), accessToken: 'first'),
    );
    await read();
    await auth.setAccessToken('second');
    await read();
    await auth.logout();
    await read();
    expect(headers, ['Bearer first', 'Bearer second', 'Bearer second', null]);
    final replacement = HttpClient(baseUrl: Uri.parse('https://example.org/'));
    addTearDown(replacement.close);
    bond(httpBond, replacement);
    session.dispose();
    expect(getProvider(httpBond), same(replacement));
    expect(isBonded(authBond), isFalse);
  });
  testWidgets(
    'Bootstrap mounts after setup, reports restore errors asynchronously and never mounts on setup failure',
    (tester) async {
      final order = <String>[];
      final pending = Completer<void>();
      Future<void> launch(bool fail) => bootstrapApp(
        app: const SizedBox(),
        setupProviders: () async {
          order.add('setup');
          if (fail) throw StateError('setup');
        },
        initialize: () {
          order.add('restore');
          return pending.future;
        },
        onRestoreError: (_, s) => order.add('error'),
        mount: (_) => order.add('mount'),
        registerPwa: () => order.add('worker'),
      );
      await launch(false);
      expect(order, ['setup', 'restore', 'mount', 'worker']);
      pending.completeError(StateError('offline'));
      await tester.pump();
      expect(order.last, 'error');
      order.clear();
      await expectLater(launch(true), throwsStateError);
      expect(order, ['setup']);
    },
  );
}
