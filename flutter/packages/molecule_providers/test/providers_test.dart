import 'package:material_ui/material_ui.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';
import 'package:shared_preferences_platform_interface/in_memory_shared_preferences_async.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_async_platform_interface.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  for (final provider in <StateProvider>[
    const ValueNotifierStateProvider(),
    const RiverpodStateProvider(),
  ]) {
    test(
      '${provider.runtimeType} store updates, middleware, subscriptions and disposal',
      () {
        setProvider(stateBond, provider);
        final trace = <(int, int)>[];
        final changes = <(int, int)>[];
        expect(getProvider(stateBond), same(provider));
        final store = createStore<int>(
          1,
          name: 'counter',
          middleware: [
            (set, get) => (next) {
              trace.add((get(), next));
              set(next.clamp(0, 10));
            },
          ],
        );
        final unsubscribe = store.subscribe(
          (next, previous) => changes.add((next, previous)),
        );
        expect(store.name, 'counter');
        expect(store.getState(), 1);
        store.update((value) => value + 1);
        store.setState(12);
        store.setState(10);
        expect(store.value, 10);
        unsubscribe();
        store.setState(-1);
        expect(store.value, 0);
        expect(trace, [(1, 2), (2, 12), (10, 10), (10, -1)]);
        expect(changes, [(2, 1), (10, 2)]);
        store.dispose();
        expect(() => store.setState(4), throwsStateError);
      },
    );
  }

  test('storage swaps preserve separate namespaces and delete native tokens on logout', () async {
    SharedPreferencesAsyncPlatform.instance =
        InMemorySharedPreferencesAsync.empty();
    FlutterSecureStorage.setMockInitialValues({});
    final tokens = SecureTokenStore();
    await tokens.write('sample');
    for (final storage in <StorageProvider>[
      PreferencesStorage(),
      SecureStorage(),
    ]) {
      setProvider(storageBond, storage);
      await getProvider(storageBond).setMany({'locale': 'en', 'theme': 'dark'});
      expect(await storage.keys(), {'theme', 'locale'});
      await storage.remove('theme');
      expect(await storage.getMany(['theme', 'locale']), {
        'theme': null,
        'locale': 'en',
      });
      await storage.clear();
      expect(await storage.keys(), isEmpty);
      expect(await SecureTokenStore().read(), 'sample');
    }
    await tokens.write(null);
    expect(await tokens.read(), isNull);
  });

  test('both theme bonds retain tokens across brightness changes', () {
    for (final mode in Brightness.values) {
      final glass = const GlassThemeProvider().build(mode);
      final material = const MaterialThemeProvider().build(mode);
      expect(glass.brightness, mode);
      expect(material.brightness, mode);
      expect(material.extension<MoleculeTheme>(), isNotNull);
      expect(glass.extension<MoleculeTheme>(), isNotNull);
      expect(material.colorScheme.primary, isNot(glass.colorScheme.primary));
    }
  });

  testWidgets('routing redirect reevaluates when authentication changes', (
    tester,
  ) async {
    final signedIn = ValueNotifier(false);
    final router = const GoRouterProvider().createRouter(
      routes: [
        GoRoute(path: '/', builder: (_, _) => const Text('private')),
        GoRoute(path: '/login', builder: (_, _) => const Text('login')),
      ],
      refreshListenable: signedIn,
      redirect: (_, state) => !signedIn.value ? '/login' : '/',
    );
    addTearDown(router.dispose);
    await tester.pumpWidget(MaterialApp.router(routerConfig: router));
    await tester.pumpAndSettle();
    expect(find.text('login'), findsOneWidget);
    signedIn.value = true;
    await tester.pumpAndSettle();
    expect(find.text('private'), findsOneWidget);
    signedIn.value = false;
    await tester.pumpAndSettle();
    expect(find.text('login'), findsOneWidget);
  });
}
