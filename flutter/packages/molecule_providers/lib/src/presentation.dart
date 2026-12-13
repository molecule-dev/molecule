import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:molecule_core/molecule_core.dart';

const themeBond = Bond<ThemeProvider>('theme');
const routingBond = Bond<RoutingProvider>('routing');

abstract interface class ThemeProvider {
  ThemeData build(Brightness brightness);
}

class MaterialThemeProvider implements ThemeProvider {
  const MaterialThemeProvider();
  @override
  ThemeData build(Brightness brightness) => brightness == Brightness.light
      ? MoleculeTheme.light()
      : MoleculeTheme.dark();
}

class GlassThemeProvider implements ThemeProvider {
  const GlassThemeProvider();
  @override
  ThemeData build(Brightness brightness) => brightness == Brightness.light
      ? MoleculeTheme.light(glass: true)
      : MoleculeTheme.dark(glass: true);
}

abstract interface class RoutingProvider {
  GoRouter createRouter({
    required List<GoRoute> routes,
    String? initialLocation,
    GoRouterRedirect? redirect,
    Listenable? refreshListenable,
  });
}

class GoRouterProvider implements RoutingProvider {
  const GoRouterProvider();
  @override
  GoRouter createRouter({
    required List<GoRoute> routes,
    String? initialLocation,
    GoRouterRedirect? redirect,
    Listenable? refreshListenable,
  }) => GoRouter(
    routes: routes,
    initialLocation: initialLocation,
    redirect: redirect,
    refreshListenable: refreshListenable,
  );
}
