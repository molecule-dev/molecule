import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);

void main() {
  test('password generator clamps length, excludes similar characters and uses safe fallback pool', () {
    expect(ui.generatePassword(-1), hasLength(8));
    expect(
      ui.generatePassword(256, {
        ui.PasswordOption.digits,
        ui.PasswordOption.noSimilar,
      }),
      matches(RegExp(r'^[2-9]{64}$')),
    );
    expect(ui.buildCharset({}), matches(RegExp(r'^[a-z0-9]+$')));
    expect(
      ui.buildCharset({...ui.defaultCharset, ui.PasswordOption.noSimilar}),
      isNot(matches(RegExp('[0Oo1lI]'))),
    );
  });
  testWidgets(
    'password generator honors policy changes, opt-in copying and explicit selection',
    (tester) async {
      final copied = <String>[];
      String? picked;
      Widget view(bool auto) => host(
        ui.PasswordGenerator(
          defaultLength: 12,
          defaultCharset: const {ui.PasswordOption.digits},
          autoCopy: auto,
          write: (value) async {
            copied.add(value);
          },
          onPick: (value) => picked = value,
        ),
      );
      await tester.pumpWidget(view(false));
      await tester.pump();
      expect(copied, isEmpty);
      expect(find.text('Length: 12'), findsOneWidget);
      await tester.tap(find.text('Use this password'));
      expect(picked, matches(RegExp(r'^\d{12}$')));
      await tester.tap(find.text('Copy'));
      await tester.pump();
      expect(copied.single, picked);
      await tester.pumpWidget(view(true));
      await tester.pump();
      expect(copied, hasLength(2));
      await tester.tap(find.text('Regenerate'));
      await tester.pump();
      await tester.pump();
      expect(copied, hasLength(3));
      await tester.tap(find.text('Digits (0-9)'));
      await tester.pump();
      await tester.pump();
      expect(copied, hasLength(4));
      await tester.tap(find.byType(Slider));
      await tester.pump();
      await tester.pump();
      expect(copied.last.length, greaterThan(12));
      await tester.tap(find.text('Use this password'));
      expect(copied.last, picked);
      await tester.pump(const Duration(seconds: 2));
    },
  );
  testWidgets(
    'secret row masks changed values, copies exact content and exposes rotation states',
    (tester) async {
      final calls = <String>[];
      Widget view(String value, int days) => host(
        ui.SecretRow(
          secret: ui.SecretRowData(
            id: 'a',
            key: 'Demo',
            value: value,
            daysUntilRotation: days,
            version: const Text('v1'),
            lastRotatedAt: const Text('Yesterday'),
          ),
          onRotate: (s) => calls.add('rotate ${s.id}'),
          onDelete: (s) => calls.add('delete ${s.id}'),
          write: (v) async {
            calls.add(v);
          },
        ),
      );
      await tester.pumpWidget(view('abc', -1));
      expect(find.text('Expired'), findsOneWidget);
      expect(find.text('•' * 8), findsOneWidget);
      expect(find.text('abc'), findsNothing);
      await tester.tap(find.text('Show'));
      await tester.pump();
      expect(find.text('abc'), findsOneWidget);
      await tester.pumpWidget(view('xyz', 0));
      expect(find.text('Rotate in 0d'), findsOneWidget);
      expect(find.text('xyz'), findsNothing);
      for (final label in ['Copy', 'Rotate', 'Delete']) {
        await tester.tap(find.text(label));
        await tester.pump();
      }
      expect(calls, ['xyz', 'rotate a', 'delete a']);
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpWidget(view('x' * 50, 3));
      expect(find.text('•' * 24), findsOneWidget);
    },
  );
}
