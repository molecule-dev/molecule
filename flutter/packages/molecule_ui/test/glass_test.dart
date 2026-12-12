import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

void main() {
  test('glass surface specs cover all 10 upstream roles with exact blur sigma and saturation', () {
    expect(ui.GlassSurfaceRole.values, hasLength(10));

    const expected = <ui.GlassSurfaceRole, (double, double, String)>{
      ui.GlassSurfaceRole.card: (
        24.0,
        1.5,
        'backdrop-blur-xl backdrop-saturate-150',
      ),
      ui.GlassSurfaceRole.modal: (
        40.0,
        1.5,
        'backdrop-blur-2xl backdrop-saturate-150',
      ),
      ui.GlassSurfaceRole.toast: (
        24.0,
        1.5,
        'backdrop-blur-xl backdrop-saturate-150',
      ),
      ui.GlassSurfaceRole.tooltip: (
        16.0,
        1.5,
        'backdrop-blur-lg backdrop-saturate-150',
      ),
      ui.GlassSurfaceRole.headerBar: (
        24.0,
        1.8,
        'backdrop-blur-xl backdrop-saturate-[1.8]',
      ),
      ui.GlassSurfaceRole.drawer: (
        40.0,
        1.5,
        'backdrop-blur-2xl backdrop-saturate-150',
      ),
      ui.GlassSurfaceRole.dropdownContent: (
        24.0,
        1.5,
        'backdrop-blur-xl backdrop-saturate-150',
      ),
      ui.GlassSurfaceRole.tabsList: (
        16.0,
        1.5,
        'backdrop-blur-lg backdrop-saturate-150',
      ),
      ui.GlassSurfaceRole.actionSheet: (
        40.0,
        1.5,
        'backdrop-blur-2xl backdrop-saturate-150',
      ),
      ui.GlassSurfaceRole.dialogOverlay: (12.0, 1.0, 'backdrop-blur-md'),
    };

    for (final entry in expected.entries) {
      final spec = ui.glassSurfaceSpec(entry.key);
      final (sigma, saturation, classes) = entry.value;
      expect(spec.role, entry.key);
      expect(spec.blurSigma, sigma);
      expect(spec.saturation, saturation);
      expect(spec.tailwindClasses, classes);
    }
  });

  test('extendGlassClassMap layers glass backdrop classes onto all 10 roles while preserving base tokens', () {
    final base = UiStyleMap(
      tokens: const {
        'headerBar': 'bg-surface border-b',
        'drawer': 'bg-surface shadow-lg',
        'dropdownContent': 'bg-surface rounded',
        'actionSheet': 'bg-surface rounded-t',
        'dialogOverlay': 'bg-overlay',
        'touchTarget': 'pointer-coarse:min-h-[44px]',
      },
      resolvers: {
        'button': ([_]) => 'inline-flex items-center',
        'card': ([_]) => 'rounded-lg border',
        'modal': ([_]) => 'rounded-xl shadow',
        'toast': ([_]) => 'rounded-md p-3',
        'tooltip': ([_]) => 'rounded px-2 py-1',
        'tabsList': ([opts]) =>
            opts?['variant'] == 'line' ? 'flex border-b' : 'flex',
      },
    );

    final glass = ui.extendGlassClassMap(base);

    expect(glass.resolve('card'), contains('backdrop-blur-xl'));
    expect(glass.resolve('card'), contains('backdrop-saturate-150'));
    expect(glass.resolve('modal'), contains('backdrop-blur-2xl'));
    expect(glass.resolve('toast'), contains('backdrop-blur-xl'));
    expect(glass.resolve('tooltip'), contains('backdrop-blur-lg'));
    expect(glass.token('headerBar'), contains('backdrop-saturate-[1.8]'));
    expect(glass.token('drawer'), contains('backdrop-blur-2xl'));
    expect(glass.token('dropdownContent'), contains('backdrop-blur-xl'));
    expect(glass.token('actionSheet'), contains('backdrop-blur-2xl'));
    expect(glass.token('dialogOverlay'), contains('backdrop-blur-md'));
    expect(glass.token('dialogOverlay'), isNot(contains('backdrop-saturate')));

    final lineTabs = glass.resolve('tabsList', const {'variant': 'line'});
    expect(lineTabs, contains('border-b'));
    expect(lineTabs, contains('backdrop-blur-lg'));

    // Non-glass tokens and resolvers pass through untouched.
    expect(glass.resolve('button'), 'inline-flex items-center');
    expect(glass.token('touchTarget'), 'pointer-coarse:min-h-[44px]');
  });

  testWidgets(
    'GlassSurface applies BackdropFilter when theme glass is true and passes child through when false',
    (tester) async {
      Widget mount({required bool glass, required ui.GlassSurfaceRole role}) =>
          MaterialApp(
            theme: MoleculeTheme.light(glass: glass),
            home: Scaffold(
              body: ui.GlassSurface(
                role: role,
                borderRadius: BorderRadius.circular(12),
                child: const Text('Frosted'),
              ),
            ),
          );

      await tester.pumpWidget(
        mount(glass: false, role: ui.GlassSurfaceRole.card),
      );
      expect(find.text('Frosted'), findsOneWidget);
      expect(find.byType(BackdropFilter), findsNothing);

      for (final role in ui.GlassSurfaceRole.values) {
        await tester.pumpWidget(mount(glass: true, role: role));
        await tester.pumpAndSettle();
        expect(find.text('Frosted'), findsOneWidget);
        expect(find.byType(BackdropFilter), findsOneWidget);
        expect(find.byType(ClipRRect), findsOneWidget);
      }

      // Without borderRadius, GlassSurface clips via ClipRect.
      await tester.pumpWidget(
        MaterialApp(
          theme: MoleculeTheme.dark(glass: true),
          home: const Scaffold(
            body: ui.GlassSurface(
              role: ui.GlassSurfaceRole.dialogOverlay,
              child: Text('Scrim'),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byType(BackdropFilter), findsOneWidget);
      expect(find.byType(ClipRect), findsOneWidget);
    },
  );
}
